// Production releases: what every Rudder surface runs right now. Each row is
// read from the surface itself, not from a registry the pipeline writes, so it
// cannot drift from what people actually get. Admins see it in Settings >
// Production releases (cloud/app/releases.js) through GET /api/admin/releases.
//
// - Release: the newest vX.Y.Z tag on GitHub and its commit. One version
//   ships everywhere from that one commit (AGENTS.md, Shipping).
// - CLI: npm's `latest` for @exla/rudder.
// - Mac app: the latest GitHub release (mac-v<version>-<build>); Sparkle reads
//   its appcast.
// - iPhone app: the App Store's public listing for ai.exla.rudder.
// - Cloud: the version and commit this control plane was built from
//   (cloud/Dockerfile RUDDER_VERSION and RUDDER_COMMIT).
// - Cloud machines: the worker image new homes start on, and the Rudder each
//   connected home reports (home-host.mjs hostInfo).

export type SurfaceStatus = "live" | "behind" | "ahead" | "error";

export type ReleaseSurface = {
  id: "cli" | "mac" | "iphone" | "cloud" | "homes";
  name: string;
  where: string;
  version: string | null;
  commit: string | null;
  /** When this version went live there: published, released or started. */
  at: string | null;
  status: SurfaceStatus;
  /** Why it could not be read (status "error"). */
  error: string | null;
  /** Something about a live surface worth a second look. */
  note: string | null;
  /** Connected homes by the Rudder they run, newest first ("homes" only). */
  homes?: { version: string | null; count: number }[];
};

export type ProductionReleases = {
  checkedAt: string;
  release: { version: string; commit: string } | null;
  releaseError: string | null;
  surfaces: ReleaseSurface[];
};

export type CloudBuild = { version: string | undefined; commit: string | undefined; startedAt: string };

type Probed = { version: string | null; commit?: string | null; at: string | null; error: string | null };

type External = {
  release: { version: string; commit: string } | null;
  releaseError: string | null;
  /** Tag name -> commit, from the same GitHub answer. */
  tags: Map<string, string>;
  cli: Probed;
  mac: Probed;
  iphone: Probed;
};

const GITHUB = "https://api.github.com/repos/exla-ai/rudder";
const NPM = "https://registry.npmjs.org/@exla%2frudder";
const APP_STORE = "https://itunes.apple.com/lookup?bundleId=ai.exla.rudder&country=us";
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

export function compareVersions(a: string, b: string): number {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (!pa || !pb) throw new Error(`cannot compare versions ${a} and ${b}`);
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The newest vX.Y.Z tag in GitHub's tag list, with its commit. */
export function newestRelease(tags: { name: string; commit: { sha: string } }[]): { version: string; commit: string } | null {
  let best: { version: string; commit: string } | null = null;
  for (const tag of tags) {
    const version = /^v(\d+\.\d+\.\d+)$/.exec(tag.name)?.[1];
    if (version && (!best || compareVersions(version, best.version) > 0)) best = { version, commit: tag.commit.sha };
  }
  return best;
}

/** "mac-v5.1.60-5001060" -> "5.1.60". */
export function macReleaseVersion(tag: string): string | null {
  return /^mac-v(\d+\.\d+\.\d+)-\d+$/.exec(tag)?.[1] ?? null;
}

/** The Rudder version a worker image is tagged with (`...:5.0.10`), or null. */
export function imageVersion(image: string | null | undefined): string | null {
  return image?.split("@")[0]?.match(/:(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/)?.[1] ?? null;
}

export function surfaceStatus(version: string | null, error: string | null, release: { version: string } | null): SurfaceStatus {
  if (error || !version) return "error";
  if (!release || !VERSION.test(version)) return "error";
  const d = compareVersions(version, release.version);
  return d === 0 ? "live" : d < 0 ? "behind" : "ahead";
}

/** Connected homes counted by the Rudder they run, newest first, unknown last. */
export function homesByVersion(images: (string | null)[]): { version: string | null; count: number }[] {
  const counts = new Map<string | null, number>();
  for (const image of images) {
    const version = imageVersion(image);
    counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  return [...counts].map(([version, count]) => ({ version, count })).sort((a, b) => {
    if (a.version === b.version) return 0;
    if (!a.version || !VERSION.test(a.version)) return 1;
    if (!b.version || !VERSION.test(b.version)) return -1;
    return compareVersions(b.version, a.version);
  });
}

type FetchJson = (url: string, what: string) => Promise<unknown>;

function fetcher(fetchImpl: typeof fetch): FetchJson {
  return async (url, what) => {
    const res = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": "rudder-cloud" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`${what} answered ${res.status}`);
    return res.json();
  };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);

async function probe(fn: () => Promise<Omit<Probed, "error">>): Promise<Probed> {
  try {
    return { ...(await fn()), error: null };
  } catch (error) {
    return { version: null, at: null, error: message(error) };
  }
}

async function readExternal(get: FetchJson): Promise<External> {
  const tagsAnswer = get(`${GITHUB}/tags?per_page=100`, "GitHub tags").then((body) => {
    if (!Array.isArray(body)) throw new Error("GitHub tags were not a list");
    return body.filter((t) => typeof t?.name === "string" && typeof t?.commit?.sha === "string") as { name: string; commit: { sha: string } }[];
  });
  const [tagList, cli, mac, iphone] = await Promise.all([
    tagsAnswer.then((list) => ({ list, error: null }), (error) => ({ list: [] as { name: string; commit: { sha: string } }[], error: message(error) })),
    probe(async () => {
      const doc = record(await get(NPM, "npm"));
      const version = text(record(doc["dist-tags"]).latest);
      if (!version) throw new Error("npm has no latest version");
      return { version, at: text(record(doc.time)[version]) };
    }),
    probe(async () => {
      const latest = record(await get(`${GITHUB}/releases/latest`, "GitHub releases"));
      const tag = text(latest.tag_name) ?? "";
      const version = macReleaseVersion(tag);
      if (!version) throw new Error(`the latest GitHub release is ${tag || "untagged"}, not a Mac release`);
      return { version, at: text(latest.published_at) };
    }),
    probe(async () => {
      const results = record(await get(APP_STORE, "The App Store")).results;
      const app = Array.isArray(results) ? record(results[0]) : {};
      const version = text(app.version);
      if (!version) throw new Error("the App Store does not list ai.exla.rudder");
      return { version, at: text(app.currentVersionReleaseDate) };
    }),
  ]);
  const tags = new Map(tagList.list.map((t) => [t.name, t.commit.sha]));
  const release = newestRelease(tagList.list);
  return {
    release,
    releaseError: tagList.error ?? (release ? null : "GitHub has no vX.Y.Z tag"),
    tags,
    cli,
    mac,
    iphone,
  };
}

export type ReleaseBoardDeps = {
  fetch: typeof fetch;
  cloud: CloudBuild;
  /** The worker image new homes start on (cloud/fly.toml RUDDER_WORKER_IMAGE). */
  workerImage: string;
  /** The image each connected home reports. */
  homeImages: () => (string | null)[];
  /** How long GitHub, npm and App Store answers are reused. */
  ttlMs?: number;
  now?: () => number;
};

/**
 * `read(fresh)` answers the board. GitHub, npm and the App Store are asked at
 * most once a minute (GitHub allows 60 unauthenticated calls an hour), or
 * every 15 seconds when the admin asks for fresh numbers; Cloud and the homes
 * are read on every call.
 */
export function releaseBoard(deps: ReleaseBoardDeps): (fresh?: boolean) => Promise<ProductionReleases> {
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? 60_000;
  const get = fetcher(deps.fetch);
  let cached: { at: number; external: Promise<External> } | null = null;
  return async (fresh = false) => {
    const at = now();
    if (!cached || at - cached.at > (fresh ? Math.min(ttl, 15_000) : ttl)) {
      cached = { at, external: readExternal(get) };
    }
    return assemble(await cached.external, deps, new Date(at).toISOString());
  };
}

function assemble(ext: External, deps: ReleaseBoardDeps, checkedAt: string): ProductionReleases {
  const { release } = ext;
  const tagCommit = (version: string | null) => (version ? ext.tags.get(`v${version}`) ?? null : null);
  const row = (id: ReleaseSurface["id"], name: string, where: string, p: Probed): ReleaseSurface => ({
    id,
    name,
    where,
    version: p.version,
    commit: p.commit !== undefined ? p.commit : tagCommit(p.version),
    at: p.at,
    status: surfaceStatus(p.version, p.error, release),
    error: p.error,
    note: null,
  });

  const { cloud } = deps;
  const cloudMissing = [!cloud.version && "RUDDER_VERSION", !cloud.commit && "RUDDER_COMMIT"].filter(Boolean);
  const cloudRow = row("cloud", "Cloud", "Web app and control plane", {
    version: cloud.version ?? null,
    commit: cloud.commit ?? null,
    at: cloud.startedAt,
    error: cloudMissing.length ? `this Cloud was built without ${cloudMissing.join(" and ")}; deploy it as the rudder-ship skill says` : null,
  });
  const cloudTag = tagCommit(cloud.version ?? null);
  if (cloudRow.status === "live" && cloudTag && cloud.commit !== cloudTag) {
    cloudRow.note = `Built from ${cloud.commit!.slice(0, 7)}, not the v${cloud.version} commit ${cloudTag.slice(0, 7)}`;
  }

  const pinned = imageVersion(deps.workerImage);
  const homes = homesByVersion(deps.homeImages());
  const homesRow = row("homes", "Cloud machines", "Worker image", {
    version: pinned,
    at: null,
    error: pinned ? null : `the worker image ${deps.workerImage || "(none)"} has no version tag`,
  });
  homesRow.homes = homes;
  const older = homes.filter((h) => h.version !== pinned).reduce((n, h) => n + h.count, 0);
  if (pinned && older) homesRow.note = `${older} ${older === 1 ? "home has" : "homes have"} not updated yet`;

  return {
    checkedAt,
    release,
    releaseError: ext.releaseError,
    surfaces: [
      row("cli", "CLI", "npm @exla/rudder", ext.cli),
      row("mac", "Mac app", "GitHub release and Sparkle appcast", ext.mac),
      row("iphone", "iPhone app", "App Store", ext.iphone),
      cloudRow,
      homesRow,
    ],
  };
}
