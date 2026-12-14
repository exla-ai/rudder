import Foundation
import Observation

/// Every project and agent (`/api/app/state`), reread while the app is on
/// screen. The rows the watch shows: what needs the user first, then what is
/// working.
@MainActor
@Observable
final class AgentStore {
    enum Phase: Equatable {
        case loading
        case signedOut
        /// The cloud machine is asleep or booting; opening the state wakes it.
        case waking
        case failed(String)
        case ready
    }

    struct Row: Identifiable, Hashable {
        let agent: AgentRef
        let project: String
        let name: String
        let label: String
        let updatedAt: Double
        var id: AgentRef { agent }
    }

    private(set) var phase: Phase = .loading
    private(set) var projects: [AppProject] = []
    private(set) var needsYou: [Row] = []
    private(set) var working: [Row] = []

    @ObservationIgnored private var poll: Task<Void, Never>?

    func agent(_ ref: AgentRef) -> (project: AppProject, agent: AppAgent)? {
        guard let project = projects.first(where: { $0.workspaceId == ref.workspace }),
              let agent = project.agents.first(where: { $0.id == ref.run }) else { return nil }
        return (project, agent)
    }

    /// Rereads now and then every 20 seconds until `stop`.
    func start() {
        poll?.cancel()
        poll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.refresh()
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    func stop() {
        poll?.cancel()
        poll = nil
    }

    func refresh() async {
        guard let client = WatchAccount.shared.client else {
            phase = .signedOut
            return
        }
        do {
            let state = try await client.state()
            if state.home?.connected == false {
                phase = .waking
            } else {
                phase = .ready
            }
            apply(state.projects)
        } catch let failure as RudderClient.Failure where failure.signedOut {
            WatchAccount.shared.signedOut()
            phase = .signedOut
        } catch let failure as RudderClient.Failure where failure.status == 503 {
            phase = .waking
        } catch is CancellationError {
            return
        } catch let error as URLError where error.code == .cancelled {
            return
        } catch {
            phase = .failed(error.localizedDescription)
        }
    }

    private func apply(_ projects: [AppProject]) {
        self.projects = projects
        var needs: [Row] = []
        var busy: [Row] = []
        for project in projects {
            for agent in project.agents {
                let row = Row(
                    agent: AgentRef(workspace: project.workspaceId, run: agent.id),
                    project: project.name,
                    name: agent.name,
                    label: agent.label,
                    updatedAt: agent.updatedAt ?? 0
                )
                if agent.needsYou {
                    needs.append(row)
                } else if agent.isActive {
                    busy.append(row)
                }
            }
        }
        needsYou = needs.sorted { $0.updatedAt > $1.updatedAt }
        working = busy.sorted { $0.updatedAt > $1.updatedAt }
    }
}
