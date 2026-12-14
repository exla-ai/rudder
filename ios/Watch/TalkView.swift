import SwiftUI

/// The conversation screen: one big circle that shows whether Rudder is
/// listening, thinking or speaking, the last words each side said, and a
/// tap to send now or start again.
struct TalkView: View {
    /// An agent the user came from ("libra: Fix the login bug"): Rudder opens
    /// by saying what it needs.
    let focus: String?
    @State private var voice = WatchVoice()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        VStack(spacing: 6) {
            Button(action: tapped) {
                ZStack {
                    Circle()
                        .fill(color.opacity(0.18))
                        .scaleEffect(1 + CGFloat(voice.level) * 0.25)
                        .animation(.easeOut(duration: 0.1), value: voice.level)
                    Circle()
                        .fill(color)
                        .padding(14)
                    Image(systemName: symbol)
                        .font(.system(size: 30, weight: .semibold))
                        .foregroundStyle(.black)
                        .symbolEffect(.variableColor.iterative, isActive: voice.state == .thinking)
                }
                .frame(width: 96, height: 96)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(accessibility)

            Text(status)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(color)
            caption
        }
        .padding(.horizontal, 4)
        .navigationTitle("Rudder")
        .toolbar {
            if voice.state.isActive {
                ToolbarItem(placement: .cancellationAction) {
                    Button("End", systemImage: "xmark") { voice.stop() }
                }
            }
        }
        .onAppear { voice.start(focus: focus) }
        .onDisappear { voice.stop() }
        .onChange(of: scenePhase) { _, phase in
            // Lowering the wrist pauses the app; the microphone goes with it.
            if phase != .active {
                voice.stop()
            }
        }
    }

    @ViewBuilder
    private var caption: some View {
        switch voice.state {
        case .error(let message):
            Text(message)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        default:
            if !voice.said.isEmpty {
                Text(voice.said)
                    .font(.caption2)
                    .multilineTextAlignment(.center)
                    .lineLimit(4)
            } else if !voice.heard.isEmpty {
                Text(voice.heard)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)
            }
        }
    }

    private func tapped() {
        switch voice.state {
        case .listening:
            voice.sendNow()
        case .idle, .error:
            voice.start(focus: nil)
        case .thinking, .speaking:
            voice.stop()
        }
    }

    private var symbol: String {
        switch voice.state {
        case .listening: "waveform"
        case .thinking: "ellipsis"
        case .speaking: "speaker.wave.2.fill"
        case .idle, .error: "mic.fill"
        }
    }

    private var color: Color {
        switch voice.state {
        case .listening: .green
        case .thinking: .blue
        case .speaking: .accentColor
        case .idle: .accentColor
        case .error: .orange
        }
    }

    private var status: String {
        switch voice.state {
        case .listening: "Listening"
        case .thinking: "Thinking"
        case .speaking: "Rudder"
        case .idle: "Tap to talk"
        case .error: "Tap to try again"
        }
    }

    private var accessibility: String {
        switch voice.state {
        case .listening: "Send now"
        case .thinking, .speaking: "Stop"
        case .idle, .error: "Talk to Rudder"
        }
    }
}
