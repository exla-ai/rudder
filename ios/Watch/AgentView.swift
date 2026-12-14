import SwiftUI
import WatchKit

/// One agent: what it is doing or asking, and what the user can do from the
/// wrist: allow or deny a permission, approve a plan, pick an answer, send a
/// message (dictated or scribbled), or talk it over with Rudder.
struct AgentView: View {
    let store: AgentStore
    let agent: AgentRef

    @State private var reply = ""
    @State private var busy = false
    @State private var notice: String?

    var body: some View {
        ScrollView {
            if let found = store.agent(agent) {
                content(project: found.project, agent: found.agent)
            } else {
                Text(store.phase == .ready ? "This agent is gone." : "Loading")
                    .foregroundStyle(.secondary)
            }
        }
        .navigationTitle(store.agent(agent)?.project.name ?? "Agent")
        .disabled(busy)
    }

    @ViewBuilder
    private func content(project: AppProject, agent: AppAgent) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(agent.name)
                .font(.headline)
                .lineLimit(4)
            Text(agent.label)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(agent.needsYou ? .orange : .secondary)

            if let ask = agent.asks.first {
                askView(ask)
            } else if let last = agent.lastMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !last.isEmpty {
                Text(last)
                    .font(.footnote)
                    .lineLimit(12)
            }

            if let notice {
                Text(notice)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            TextField("Reply", text: $reply)
                .submitLabel(.send)
                .onSubmit { send() }

            NavigationLink(value: WatchRoute.talk(focus: "\(project.name): \(agent.name)")) {
                Label("Talk about it", systemImage: "waveform")
            }
        }
    }

    @ViewBuilder
    private func askView(_ ask: AppAsk) -> some View {
        switch ask.kind {
        case "plan":
            if !ask.detail.isEmpty {
                Text(ask.detail)
                    .font(.footnote)
                    .lineLimit(10)
            }
            Button("Approve plan", systemImage: "checkmark") {
                answer(ask, ["approve": true], done: "Plan approved.")
            }
            .tint(.green)
        case "question" where ask.questions.count == 1 && !ask.questions[0].multiSelect && !ask.questions[0].options.isEmpty:
            let question = ask.questions[0]
            Text(question.question)
                .font(.footnote)
            ForEach(question.options, id: \.self) { option in
                Button(option) {
                    answer(ask, ["answers": [question.question: option]], done: "Answered.")
                }
            }
        case "question":
            // Several questions, or one without options: say the answers.
            ForEach(ask.questions, id: \.self) { question in
                Text(question.question)
                    .font(.footnote)
            }
        default:
            Text(ask.tool.map { "\($0): \(ask.detail)" } ?? ask.detail)
                .font(.footnote.monospaced())
                .lineLimit(8)
            HStack {
                Button("Allow") {
                    answer(ask, ["behavior": "allow"], done: "Allowed.")
                }
                .tint(.green)
                Button("Deny") {
                    answer(ask, ["behavior": "deny", "message": "The user denied this from their watch."], done: "Denied.")
                }
                .tint(.red)
            }
        }
    }

    private func answer(_ ask: AppAsk, _ decision: [String: any Sendable], done: String) {
        guard let client = WatchAccount.shared.client else { return }
        let agent = agent
        run(done: done) {
            try await client.answer(ask.id, of: agent, with: decision)
        }
    }

    private func send() {
        let text = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, let client = WatchAccount.shared.client else { return }
        let agent = agent
        run(done: "Sent.") {
            try await client.send(text, to: agent)
        }
        reply = ""
    }

    private func run(done: String, _ work: @escaping @Sendable () async throws -> Void) {
        busy = true
        notice = nil
        Task {
            do {
                try await work()
                WKInterfaceDevice.current().play(.success)
                notice = done
            } catch {
                WKInterfaceDevice.current().play(.failure)
                notice = error.localizedDescription
            }
            busy = false
            await store.refresh()
        }
    }
}
