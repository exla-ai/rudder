import { projectEngineAuthority } from "../engine-authority.js";
import { queryPreviewOwner, type RegisteredPreviewProcess } from "./engine.js";
import { PrivatePreviewDirectory, observeLinuxPreviewListeners, previewProcessMatches, type PreviewListener, type PrivatePreview } from "./previews.js";

type Project = { workspaceId: string; dir: string };
export type DiscoveredPreviewListener = {
  workspaceId: string;
  workspacePath: string;
  pid: number;
  processStart: string;
  port: number;
  origin: string;
  protocol?: "http" | "https";
  label?: string;
};
/** One Home-wide directory owns Serve reconciliation. Fabric projects use
 * native App receipts; dashboard-owned projects may supply discovered project
 * dev-server listeners through `discover`. */
export class HomePrivatePreviews {
  #projects = new Map<string, RegisteredPreviewProcess[]>();
  #discovered = new Map<string, DiscoveredPreviewListener[]>();
  #roots = new Map<string,string>();
  #scanning?: Promise<void>;
  constructor(readonly tenantId: string, readonly directory = new PrivatePreviewDirectory(),
    readonly query = queryPreviewOwner, readonly observe = observeLinuxPreviewListeners,
    readonly discover?: (projects: Project[]) => Promise<DiscoveredPreviewListener[]> | DiscoveredPreviewListener[]) {}
  reconcile(projects: Project[]): Promise<void> {
    if (this.#scanning) return this.#scanning;
    return this.#scanning = this.#reconcile(projects).finally(() => { this.#scanning = undefined; });
  }
  async #reconcile(projects: Project[]): Promise<void> {
    const next = new Map<string, RegisteredPreviewProcess[]>();
    const nonFabric: Project[] = [];
    // One native owner snapshot at a time. Each spawn forks the Home supervisor,
    // which also relays every terminal: about 5 ms of blocked event loop at its
    // size, so four at once held keystrokes and frames for ~20 ms per batch,
    // ~100 ms per scan with 22 projects. A disappeared owner clears its reports
    // in this tick rather than preserving stale published URLs.
    for (const project of projects.slice(0, 64)) {
      try {
        // Only a Fabric engine registers previews. A dashboard-owned project
        // has none, so it costs no native process or dashboard round trip.
        if (projectEngineAuthority(project.dir) !== "fabric") {
          nonFabric.push(project);
          continue;
        }
        const rows = await this.query(project.dir, "previews");
        if (Array.isArray(rows)) next.set(project.workspaceId, rows as RegisteredPreviewProcess[]);
      } catch { /* no current custody, so no preview */ }
    }
    const nextDiscovered = new Map<string, DiscoveredPreviewListener[]>();
    const discoveredRows = this.discover && nonFabric.length ? await this.discover(nonFabric) : [];
    for (const entry of discoveredRows) {
      if (!nonFabric.some((project) => project.workspaceId === entry.workspaceId)) continue;
      const list = nextDiscovered.get(entry.workspaceId) ?? [];
      list.push(entry);
      nextDiscovered.set(entry.workspaceId, list);
    }
    this.#projects = next;
    this.#discovered = nextDiscovered;
    this.#roots = new Map(projects.slice(0,64).map(project=>[project.workspaceId,project.dir]));
    const processes = [...next.values()].flat().map(row => ({tenantId:this.tenantId,
      projectId:row.scope.projectId,workspaceId:row.scope.workspaceId,attemptId:row.scope.attemptId,
      workspacePath:row.workspacePath,pid:row.pid,processStart:row.processStart,protocol:row.protocol,role:row.role}));
    const discoveredListeners: PreviewListener[] = [...nextDiscovered.values()].flat().map((entry) => ({
      tenantId: this.tenantId,
      projectId: entry.workspaceId,
      workspaceId: entry.workspaceId,
      attemptId: `${entry.pid}:${entry.processStart}`,
      workspacePath: entry.workspacePath,
      pid: entry.pid,
      processStart: entry.processStart,
      port: entry.port,
      protocol: entry.protocol ?? "http",
      origin: entry.origin,
      role: "preview",
    }));
    await this.directory.reconcile([...(await this.observe(processes)), ...discoveredListeners]);
  }
  async processMatches(item: PreviewListener): Promise<boolean> {
    if (item.tenantId !== this.tenantId) return false;
    for (const [workspace, records] of this.#projects) {
      const prior = records.find(row => row.scope.projectId === item.projectId && row.scope.workspaceId === item.workspaceId
        && row.scope.attemptId === item.attemptId && row.pid === item.pid && row.processStart === item.processStart);
      const repo = this.#roots.get(workspace);
      if (!prior || !repo) continue;
      try {
        // Probes and Serve commands can outlive an owner observation. Recheck
        // actual App custody before and after readiness, including owner epoch.
        const current = await this.query(repo,"previews",undefined,AbortSignal.timeout(1500));
        return Array.isArray(current) && current.some((row: RegisteredPreviewProcess) =>
          row.pid === prior.pid && row.processStart === prior.processStart && row.protocol === prior.protocol
          && row.workspacePath === prior.workspacePath && row.scope.projectId === prior.scope.projectId
          && row.scope.workspaceId === prior.scope.workspaceId && row.scope.attemptId === prior.scope.attemptId && row.scope.ownerEpoch === prior.scope.ownerEpoch
          && row.owner.owner_id === prior.owner.owner_id && row.owner.epoch === prior.owner.epoch)
          && await previewProcessMatches(item);
      } catch { return false; }
    }
    const discovered = this.#discovered.get(item.projectId);
    if (discovered?.some((entry) => entry.workspaceId === item.workspaceId
      && `${entry.pid}:${entry.processStart}` === item.attemptId && entry.pid === item.pid
      && entry.processStart === item.processStart && entry.port === item.port && entry.origin === item.origin)) {
      return previewProcessMatches(item);
    }
    return false;
  }
  snapshot(workspaceId: string): PrivatePreview[] {
    const rows = this.#projects.get(workspaceId) ?? [];
    const discovered = this.#discovered.get(workspaceId) ?? [];
    return this.directory.snapshot().filter(item =>
      rows.some(row => row.scope.projectId === item.projectId
        && row.scope.workspaceId === item.workspaceId && row.scope.attemptId === item.attemptId
        && row.pid === item.pid && row.processStart === item.processStart)
      || discovered.some(entry => entry.workspaceId === item.projectId
        && entry.workspaceId === item.workspaceId && `${entry.pid}:${entry.processStart}` === item.attemptId
        && entry.pid === item.pid && entry.processStart === item.processStart));
  }
  labelFor(workspaceId: string, port: number): string | null {
    return this.#discovered.get(workspaceId)?.find((entry) => entry.port === port)?.label ?? null;
  }
  async register(project: Project, request: unknown): Promise<unknown> {
    // This records an already-owned process. It cannot start a process or grant
    // custody to a project inferred from a path.
    return this.query(project.dir, "preview-register", request);
  }
}
