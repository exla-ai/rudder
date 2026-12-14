import SwiftUI

/// Where the watch app goes: an agent (from a list row or a notification),
/// or a conversation, maybe about an agent.
enum WatchRoute: Hashable {
    case agent(AgentRef)
    case talk(focus: String?)
}

/// Notification taps and buttons push onto the home screen's stack.
@MainActor
@Observable
final class WatchRouter {
    static let shared = WatchRouter()
    var path: [WatchRoute] = []

    func open(_ route: WatchRoute) {
        path = [route]
    }
}

struct RootView: View {
    @State private var account = WatchAccount.shared
    @State private var store = AgentStore()
    @State private var router = WatchRouter.shared
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationStack(path: $router.path) {
            Group {
                if account.token == nil {
                    SignedOutView()
                } else {
                    HomeView(store: store)
                }
            }
            .navigationDestination(for: WatchRoute.self) { route in
                switch route {
                case .agent(let agent):
                    AgentView(store: store, agent: agent)
                case .talk(let focus):
                    TalkView(focus: focus)
                }
            }
        }
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active, account.token != nil {
                store.start()
            } else {
                store.stop()
            }
        }
        .onChange(of: account.token) { _, token in
            if token != nil, scenePhase == .active {
                store.start()
            }
        }
        #if DEBUG
        // ios/scripts/qa.sh watch: `-qaOpen agent` or `-qaOpen talk` for its screenshots.
        .onChange(of: store.phase) { _, phase in
            guard phase == .ready, router.path.isEmpty else { return }
            switch UserDefaults.standard.string(forKey: "qaOpen") {
            case "agent":
                if let row = store.needsYou.first ?? store.working.first {
                    router.open(.agent(row.agent))
                }
            case "talk":
                router.open(.talk(focus: nil))
            default:
                break
            }
        }
        #endif
    }
}

struct SignedOutView: View {
    var body: some View {
        ScrollView {
            VStack(spacing: 10) {
                Image("Logo")
                    .resizable()
                    .scaledToFit()
                    .frame(width: 44, height: 44)
                Text("Open Rudder on your iPhone")
                    .font(.headline)
                    .multilineTextAlignment(.center)
                Text("Sign in there and your watch signs in too.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
            .padding(.top, 8)
        }
    }
}

struct HomeView: View {
    let store: AgentStore

    var body: some View {
        List {
            NavigationLink(value: WatchRoute.talk(focus: nil)) {
                Label("Talk to Rudder", systemImage: "waveform")
                    .font(.headline)
                    .foregroundStyle(Color.accentColor)
            }

            Section("Needs you") {
                switch store.phase {
                case .loading where store.projects.isEmpty:
                    note("Checking your agents")
                case .signedOut:
                    note("Open Rudder on your iPhone to sign in")
                case .waking where store.projects.isEmpty:
                    note("Your cloud machine is waking up")
                case .failed(let message) where store.projects.isEmpty:
                    note(message)
                default:
                    if store.needsYou.isEmpty {
                        note("Nothing needs you right now")
                    }
                    ForEach(store.needsYou) { row in
                        AgentRow(row: row, symbol: "exclamationmark.bubble.fill", tint: .orange)
                    }
                }
            }

            if !store.working.isEmpty {
                Section("Working") {
                    ForEach(store.working) { row in
                        AgentRow(row: row, symbol: "circle.dotted", tint: .blue)
                    }
                }
            }
        }
        .navigationTitle("Rudder")
        .refreshable { await store.refresh() }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.secondary)
    }
}

struct AgentRow: View {
    let row: AgentStore.Row
    let symbol: String
    let tint: Color

    var body: some View {
        NavigationLink(value: WatchRoute.agent(row.agent)) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: symbol)
                    .foregroundStyle(tint)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.name)
                        .font(.footnote.weight(.semibold))
                        .lineLimit(2)
                    Text("\(row.project) · \(row.label)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
    }
}
