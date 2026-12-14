import AVFoundation
import Foundation
import Observation
import WatchKit

/// "Talk to Rudder" on the wrist, one turn at a time.
///
/// watchOS gives an app no WebSocket of its own here, so the realtime
/// session the phone holds lives on the control plane instead
/// (cloud/src/voice-turns.ts). The watch records what the user says as a
/// 24 kHz WAV, stops when they go quiet (or tap), posts it to
/// `/api/app/voice/turn` and plays the spoken answer that comes back, then
/// listens again until the user is done or says nothing.
@MainActor
@Observable
final class WatchVoice {
    enum State: Equatable {
        case idle
        case listening
        case thinking
        case speaking
        case error(String)

        var isActive: Bool {
            switch self {
            case .listening, .thinking, .speaking: true
            case .idle, .error: false
            }
        }
    }

    private(set) var state: State = .idle
    /// The microphone (listening) or the reply (speaking), 0 to 1.
    private(set) var level: Float = 0
    /// What the user said last, as Rudder heard it.
    private(set) var heard = ""
    /// What Rudder said last.
    private(set) var said = ""

    /// Speech louder than this starts a turn; after speech, this long below
    /// `quietDb` ends it.
    private static let speechDb: Float = -34
    private static let quietDb: Float = -42
    private static let quietToSend: Duration = .milliseconds(1_300)
    /// Listening with nobody talking for this long ends the conversation.
    private static let noSpeechTimeout: Duration = .seconds(8)
    private static let maxTurn: TimeInterval = 60

    @ObservationIgnored private var conversation: String?
    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored private var generation = 0
    private let file = FileManager.default.temporaryDirectory.appendingPathComponent("rudder-turn.wav")

    /// Opens a conversation. With `focus` (an agent the user tapped) Rudder
    /// speaks first, saying what it needs; otherwise the watch listens.
    func start(focus: String?) {
        guard !state.isActive else { return }
        generation += 1
        heard = ""
        said = ""
        conversation = nil
        let id = generation
        loop = Task { [weak self] in
            guard let self else { return }
            guard await Self.microphoneAllowed() else {
                self.fail(id, "Rudder needs the microphone. Allow it in the Watch app on your iPhone, Privacy, Microphone.")
                return
            }
            do {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playAndRecord, mode: .default, options: [])
                try session.setActive(true)
            } catch {
                self.fail(id, "The microphone is busy: \(error.localizedDescription)")
                return
            }
            if let focus, !focus.isEmpty {
                await self.send(id, recording: nil, focus: focus)
            } else {
                await self.listen(id)
            }
        }
    }

    /// The user tapped while listening: send what they said now.
    func sendNow() {
        guard state == .listening, let recorder, recorder.isRecording else { return }
        let id = generation
        loop?.cancel()
        loop = Task { [weak self] in
            await self?.finishListening(id)
        }
    }

    /// Ends the conversation and lets go of the microphone.
    func stop() {
        finish(error: nil)
    }

    // MARK: - Turns

    private func listen(_ id: Int) async {
        guard id == generation else { return }
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 24_000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        let recorder: AVAudioRecorder
        do {
            try? FileManager.default.removeItem(at: file)
            recorder = try AVAudioRecorder(url: file, settings: settings)
        } catch {
            fail(id, "Could not start recording: \(error.localizedDescription)")
            return
        }
        recorder.isMeteringEnabled = true
        guard recorder.record(forDuration: Self.maxTurn) else {
            fail(id, "Could not start recording.")
            return
        }
        self.recorder = recorder
        state = .listening
        WKInterfaceDevice.current().play(.start)

        let clock = ContinuousClock()
        let opened = clock.now
        var spoke = false
        var quietSince: ContinuousClock.Instant?
        while id == generation, !Task.isCancelled, recorder.isRecording {
            recorder.updateMeters()
            let power = recorder.averagePower(forChannel: 0)
            level = max(0, min(1, (power + 55) / 50))
            if power > Self.speechDb {
                spoke = true
                quietSince = nil
            } else if spoke, power < Self.quietDb {
                quietSince = quietSince ?? clock.now
                if let since = quietSince, clock.now - since > Self.quietToSend {
                    break
                }
            }
            if !spoke, clock.now - opened > Self.noSpeechTimeout {
                // Nobody said anything: the conversation is over.
                recorder.stop()
                finish(error: nil)
                return
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        guard id == generation, !Task.isCancelled else { return }
        await finishListening(id)
    }

    private func finishListening(_ id: Int) async {
        guard id == generation, let recorder else { return }
        recorder.stop()
        self.recorder = nil
        level = 0
        let recording: Data
        do {
            recording = try Data(contentsOf: file)
        } catch {
            fail(id, "Could not read the recording: \(error.localizedDescription)")
            return
        }
        WKInterfaceDevice.current().play(.click)
        await send(id, recording: recording, focus: nil)
    }

    private struct TurnReply: Decodable {
        let conversation: String
        let heard: String
        let said: String
        let audio: String
        let end: Bool
    }

    private func send(_ id: Int, recording: Data?, focus: String?) async {
        guard let client = WatchAccount.shared.client else {
            fail(id, "Open Rudder on your iPhone to sign in.")
            return
        }
        state = .thinking
        var query: [URLQueryItem] = []
        if let conversation {
            query.append(URLQueryItem(name: "conversation", value: conversation))
        }
        if let focus {
            query.append(URLQueryItem(name: "focus", value: focus))
        }
        let reply: TurnReply
        do {
            let data = try await client.call("POST", "api/app/voice/turn", query: query, raw: recording ?? Data(), contentType: "audio/wav", timeout: 170)
            reply = try JSONDecoder().decode(TurnReply.self, from: data)
        } catch let failure as RudderClient.Failure {
            if failure.signedOut {
                WatchAccount.shared.signedOut()
            }
            if failure.status == 404 {
                conversation = nil
            }
            fail(id, failure.message)
            return
        } catch {
            fail(id, "Can't reach Rudder: \(error.localizedDescription)")
            return
        }
        guard id == generation else { return }
        conversation = reply.conversation
        if !reply.heard.isEmpty {
            heard = reply.heard
        }
        said = reply.said
        await speak(id, Data(base64Encoded: reply.audio) ?? Data())
        guard id == generation else { return }
        if reply.end {
            finish(error: nil)
        } else {
            await listen(id)
        }
    }

    private func speak(_ id: Int, _ wav: Data) async {
        guard wav.count > 44, let player = try? AVAudioPlayer(data: wav) else { return }
        player.isMeteringEnabled = true
        self.player = player
        state = .speaking
        WKInterfaceDevice.current().play(.success)
        player.play()
        while id == generation, !Task.isCancelled, player.isPlaying {
            player.updateMeters()
            level = max(0, min(1, (player.averagePower(forChannel: 0) + 50) / 45))
            try? await Task.sleep(for: .milliseconds(80))
        }
        self.player = nil
        level = 0
    }

    // MARK: - State

    private func fail(_ id: Int, _ message: String) {
        guard id == generation else { return }
        finish(error: message)
    }

    private func finish(error: String?) {
        generation += 1
        loop?.cancel()
        loop = nil
        recorder?.stop()
        recorder = nil
        player?.stop()
        player = nil
        level = 0
        if let conversation, let client = WatchAccount.shared.client {
            // Frees the server's realtime session now rather than when it idles out.
            Task { _ = try? await client.call("POST", "api/app/voice/turn/end", query: [URLQueryItem(name: "conversation", value: conversation)], timeout: 15) }
        }
        conversation = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        if let error {
            WKInterfaceDevice.current().play(.failure)
            state = .error(error)
        } else {
            state = .idle
        }
    }

    private static func microphoneAllowed() async -> Bool {
        switch AVAudioApplication.shared.recordPermission {
        case .granted:
            return true
        case .denied:
            return false
        default:
            return await AVAudioApplication.requestRecordPermission()
        }
    }
}
