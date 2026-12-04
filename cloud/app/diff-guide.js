// Pure narrative walkthrough model for the Changes panel's Guide view
// (diff-panel.js). Groups changed files into ordered architectural layers and
// story chapters, extracts modified symbol names, computes layer flow metrics,
// and attaches concise static hunk callouts. Free of DOM globals so Node tests
// can import it directly.

export const ARCHITECTURE_LAYERS = [
  { key: "schema", order: 1, title: "Schema & Configuration", shortTitle: "Schema & Config" },
  { key: "engine", order: 2, title: "Engine & Native Core", shortTitle: "Engine & Core" },
  { key: "backend", order: 3, title: "Backend & Worker", shortTitle: "Backend & Worker" },
  { key: "app", order: 4, title: "App & Interface", shortTitle: "App & UI" },
  { key: "tests", order: 5, title: "Tests & Verification", shortTitle: "Tests" },
  { key: "docs", order: 6, title: "Documentation", shortTitle: "Docs" },
];

const LAYER_BY_KEY = new Map(ARCHITECTURE_LAYERS.map((l) => [l.key, l]));

const STOP_SYMBOLS = new Set([
  "if", "else", "for", "while", "switch", "case", "catch", "try", "return",
  "new", "delete", "typeof", "void", "await", "import", "export", "default",
  "from", "as", "get", "set", "constructor", "super", "this", "test", "it",
  "describe", "before", "after", "beforeEach", "afterEach", "main", "anonymous",
]);

/**
 * Classify a repository-relative path into one of the 6 ordered architectural layers.
 */
export function classifyFileLayer(filePath) {
  const norm = String(filePath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  const lower = norm.toLowerCase();
  const parts = lower.split("/");
  const base = parts[parts.length - 1] || "";
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : "";

  // 1. Tests & Verification first so test fixtures/snapshots never leak into Schema or Core.
  if (
    /(^|\/)(tests?|__tests__|specs?|tui-integration-tests)\//.test(lower)
    || /\.(test|spec)\.[^/]+$/.test(lower)
    || /_(test|tests|spec)\.[^/]+$/.test(lower)
    || base === "tests.rs"
  ) {
    return LAYER_BY_KEY.get("tests");
  }

  // 2. Documentation.
  if (
    ext === "md" || ext === "markdown" || ext === "mdx" || ext === "rst"
    || lower.startsWith("docs/")
    || /^(readme|changelog|license|contributing|agents|plan)(\.[a-z0-9]+)?$/.test(base)
  ) {
    return LAYER_BY_KEY.get("docs");
  }

  // 3. Schema & Configuration.
  if (
    /(^|\/)(migrations?|schema|schemas|prisma)\//.test(lower)
    || ["sql", "toml", "yaml", "yml", "json", "jsonc", "lock", "prisma", "graphql", "proto", "env"].includes(ext)
    || base === "dockerfile" || base.startsWith("dockerfile.")
    || base === "makefile" || base === ".gitignore" || base === ".npmrc"
    || /(^|\/)(schema|types|config|settings|constants)\.(ts|js|mjs|cjs|mts|cts|rs|py|go)$/.test(lower)
    || /\.config\.(ts|js|mjs|cjs|mts|cts)$/.test(lower)
    || lower.endsWith(".d.ts")
  ) {
    return LAYER_BY_KEY.get("schema");
  }

  // 4. Engine & Native Core.
  if (
    lower.startsWith("native/")
    || lower.startsWith("engine/")
    || lower.startsWith("core/")
    || ["rs", "c", "h", "cpp", "cc", "hpp", "zig"].includes(ext)
  ) {
    return LAYER_BY_KEY.get("engine");
  }

  // 5. App & Interface.
  if (
    lower.startsWith("cloud/app/")
    || lower.startsWith("cloud/editor/")
    || lower.startsWith("site/")
    || lower.startsWith("mac/")
    || lower.startsWith("ios/")
    || lower.startsWith("app/")
    || lower.startsWith("web/")
    || lower.startsWith("ui/")
    || /\/(ui|components|views|screens|pages|styles)\//.test(`/${lower}`)
    || ["css", "scss", "less", "html", "htm", "jsx", "tsx", "vue", "svelte", "swift", "svg", "webmanifest"].includes(ext)
  ) {
    return LAYER_BY_KEY.get("app");
  }

  // 6. Backend & Worker (cloud/src, cloud/worker, src, scripts, APIs, RPC, workers).
  return LAYER_BY_KEY.get("backend");
}

function parseSymbolFromLine(line) {
  const s = String(line || "").trim();
  if (!s || s.startsWith("//") || s.startsWith("/*") || s.startsWith("*")) return null;

  const patterns = [
    // JS / TS functions, classes, const arrow/fn bindings
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/,
    /^(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
    // Rust fn / struct / enum / trait / impl
    /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)/,
    /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/,
    /^impl(?:<[^>]*>)?\s+(?:[A-Za-z_][\w:]*\s+for\s+)?([A-Za-z_]\w*)/,
    // Python / Go / Swift
    /^(?:async\s+)?def\s+([A-Za-z_]\w*)/,
    /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_]\w*)/,
    // SQL DDL
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP\s+)?(?:TABLE|VIEW|FUNCTION|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)/i,
    // CSS class or custom element rule in hunk header
    /^(\.[A-Za-z_-][\w-]*)(?=[\s,:{.[])/,
    // Class method shorthand
    /^(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*\{$/,
  ];

  for (const re of patterns) {
    const m = re.exec(s);
    if (m && m[1] && !STOP_SYMBOLS.has(m[1]) && m[1].length <= 42) {
      return m[1];
    }
  }
  return null;
}

/**
 * Extract up to `limit` meaningful function, type, or selector names touched by `file`.
 */
export function extractChangedSymbols(file, limit = 5) {
  const found = [];
  const seen = new Set();
  const push = (sym) => {
    if (!sym || seen.has(sym) || STOP_SYMBOLS.has(sym)) return;
    seen.add(sym);
    found.push(sym);
  };

  for (const hunk of file?.hunks || []) {
    if (hunk.context) push(parseSymbolFromLine(hunk.context));
    if (found.length >= limit) return found;
  }

  for (const hunk of file?.hunks || []) {
    for (const ln of hunk.lines || []) {
      if (ln.kind !== "add" && ln.kind !== "del") continue;
      push(parseSymbolFromLine(ln.text));
      if (found.length >= limit) return found;
    }
  }

  return found;
}

const AUTH_RE = /\b(authorize|authenticate|verifyToken|verifySignature|checkPermission|hasPermission|capability|csrf|hmac|timingSafeEqual|bearerToken|sessionToken|requireAuth|accessControl|oauth|jwt|validateOrigin)\b/;
const EPOCH_RE = /\b(owner_epoch|run_epoch|ownerEpoch|runEpoch|idempotency_key|idempotencyKey|Mutex|RwLock|Atomic(?:Bool|Usize|U64|I64)|cas_ref|lease_token|fencing)\b/;
const SCHEMA_DDL_RE = /\b(CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|PRAGMA\s+user_version|SCHEMA_VERSION)\b/i;
const EXPORT_DECL_RE = /^(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+([A-Za-z_]\w*))/;
const TEST_CASE_RE = /^\s*(?:test|it|nodeTest)\s*\(|^\s*#\[(?:tokio::)?test\]/;
const DEP_CONFIG_RE = /^\s*(?:"(?:dependencies|devDependencies|peerDependencies|optionalDependencies|scripts|engines)"|\[(?:dependencies|dev-dependencies|workspace\.dependencies|build-dependencies)\]|FROM\s+\S+)/;

function hunkAnchorLine(hunk, ln) {
  return ln?.newNo || ln?.oldNo || hunk?.newStart || hunk?.oldStart || 1;
}

/**
 * Deterministic static heuristics over `file.hunks` returning at most 2 concise,
 * high-signal notes (`{ kind: "note" | "caution", line, hunkIndex, text }`).
 */
export function detectFileNotes(file) {
  if (!file || file.binary) return [];
  const hunks = file.hunks || [];
  if (!hunks.length) return [];

  const layer = classifyFileLayer(file.path);
  const isTest = layer.key === "tests";
  const isDocs = layer.key === "docs";
  if (isDocs) return [];

  const candidates = [];
  const addedExports = new Map();
  const removedExports = new Map();

  let authHit = null;
  let epochHit = null;
  let schemaHit = null;
  let depHit = null;
  let testHit = null;

  const base = (file.path.split("/").pop() || "").toLowerCase();
  const isMigrationPath = /(^|\/)migrations?\//.test(file.path.toLowerCase()) || base.endsWith(".sql");
  const isDepManifest = /^(package\.json|cargo\.toml|fly\.toml|tsconfig(\..+)?\.json|dockerfile(\..+)?)$/.test(base);

  for (let hIdx = 0; hIdx < hunks.length; hIdx += 1) {
    const hunk = hunks[hIdx];
    for (const ln of hunk.lines || []) {
      if (ln.kind !== "add" && ln.kind !== "del") continue;
      const text = ln.text || "";
      const loc = { line: hunkAnchorLine(hunk, ln), hunkIndex: hIdx };

      if (!isTest && !authHit && AUTH_RE.test(text)) {
        authHit = loc;
      }
      if (!isTest && !epochHit && EPOCH_RE.test(text)) {
        epochHit = loc;
      }
      if (!schemaHit && (isMigrationPath || SCHEMA_DDL_RE.test(text))) {
        schemaHit = loc;
      }
      if (isDepManifest && !depHit && DEP_CONFIG_RE.test(text)) {
        depHit = loc;
      }
      if (isTest && ln.kind === "add" && !testHit && TEST_CASE_RE.test(text)) {
        testHit = loc;
      }

      if (!isTest) {
        const exp = EXPORT_DECL_RE.exec(text.trim());
        const sym = exp ? (exp[1] || exp[2]) : null;
        if (sym) {
          if (ln.kind === "add" && !addedExports.has(sym)) addedExports.set(sym, loc);
          if (ln.kind === "del" && !removedExports.has(sym)) removedExports.set(sym, loc);
        }
      }
    }
  }

  if (authHit) {
    candidates.push({ kind: "caution", ...authHit, text: "Touches auth or capability check" });
  }
  if (epochHit) {
    candidates.push({ kind: "caution", ...epochHit, text: "Touches concurrency or epoch invariant" });
  }
  if (schemaHit) {
    candidates.push({ kind: "caution", ...schemaHit, text: "Schema or persistence format change" });
  }

  for (const [sym, loc] of removedExports) {
    if (!addedExports.has(sym)) {
      candidates.push({ kind: "caution", ...loc, text: "Removes or renames exported API symbol" });
      break;
    }
  }

  if (depHit) {
    candidates.push({ kind: "note", ...depHit, text: "Updates dependencies or build configuration" });
  }

  for (const [sym, loc] of addedExports) {
    if (!removedExports.has(sym)) {
      candidates.push({ kind: "note", ...loc, text: "New exported API surface" });
      break;
    }
  }

  if (testHit) {
    candidates.push({ kind: "note", ...testHit, text: "Test coverage added" });
  }

  return candidates.slice(0, 2);
}

function directoryBucket(filePath) {
  const parts = String(filePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length <= 1) return "root";
  parts.pop();
  return parts.slice(0, 2).join("/");
}

function sameDirRoleBucket(filePath) {
  const base = (String(filePath || "").split("/").pop() || "").toLowerCase();
  if (/\.(css|scss|less)$/.test(base)) return "Styles";
  if (/\.(html|htm|svg|webmanifest)$/.test(base)) return "Markup & Assets";
  if (/(model|guide|state|store|schema|types|core|util|helper)/.test(base)) return "Models & Core";
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const prefix = stem.split(/[-_.]/)[0];
  return prefix ? `${prefix} module` : "Components";
}

/**
 * Sub-group a single-layer file list (>= 4 files) into 2 to 4 crisp chapters
 * by directory prefix (or module role when all files share one directory).
 */
function subgroupSingleLayer(layer, files) {
  const byDir = new Map();
  for (const f of files) {
    const key = directoryBucket(f.path);
    if (!byDir.has(key)) byDir.set(key, []);
    byDir.get(key).push(f);
  }

  let groups;
  if (byDir.size >= 2) {
    groups = [...byDir.entries()].map(([label, list]) => ({ label, files: list }));
  } else {
    // All files live in a single directory: group by role/stem, falling back to balanced chunks.
    const byRole = new Map();
    for (const f of files) {
      const key = sameDirRoleBucket(f.path);
      if (!byRole.has(key)) byRole.set(key, []);
      byRole.get(key).push(f);
    }
    if (byRole.size >= 2) {
      groups = [...byRole.entries()].map(([label, list]) => ({ label, files: list }));
    } else {
      const targetChapters = files.length >= 7 ? 3 : 2;
      const size = Math.ceil(files.length / targetChapters);
      groups = [];
      for (let i = 0; i < files.length; i += size) {
        const chunk = files.slice(i, i + size);
        const firstBase = chunk[0].path.split("/").pop() || chunk[0].path;
        const lastBase = chunk[chunk.length - 1].path.split("/").pop() || chunk[chunk.length - 1].path;
        const label = chunk.length === 1 ? firstBase : `${firstBase} to ${lastBase}`;
        groups.push({ label, files: chunk });
      }
    }
  }

  // Cap at 4 crisp chapters by merging overflow tail buckets into the 4th bucket.
  if (groups.length > 4) {
    const head = groups.slice(0, 3);
    const tailFiles = groups.slice(3).flatMap((g) => g.files);
    const tailLabels = groups.slice(3).map((g) => g.label);
    const mergedLabel = tailLabels.length === 1 ? tailLabels[0] : `${tailLabels[0]} + ${tailLabels.length - 1} more`;
    groups = [...head, { label: mergedLabel, files: tailFiles }];
  }

  return groups.map((g) => ({
    layer,
    title: `${layer.title}: ${g.label}`,
    files: g.files,
  }));
}

function joinNatural(items) {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

function summarizeChapter(files, symbols) {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  let renamed = 0;
  for (const f of files) {
    if (f.kind === "added") added += 1;
    else if (f.kind === "deleted") deleted += 1;
    else if (f.kind === "renamed") renamed += 1;
    else modified += 1;
  }

  let actionText;
  if (files.length === 1) {
    const name = files[0].path.split("/").pop() || files[0].path;
    const verb = added ? "Adds" : deleted ? "Removes" : renamed ? "Renames" : "Updates";
    actionText = `${verb} ${name}`;
  } else {
    const parts = [];
    if (added) parts.push(`adds ${added} ${added === 1 ? "file" : "files"}`);
    if (modified) parts.push(`updates ${modified} ${modified === 1 ? "file" : "files"}`);
    if (renamed) parts.push(`renames ${renamed} ${renamed === 1 ? "file" : "files"}`);
    if (deleted) parts.push(`removes ${deleted} ${deleted === 1 ? "file" : "files"}`);
    const joined = joinNatural(parts);
    actionText = joined ? joined.charAt(0).toUpperCase() + joined.slice(1) : `Touches ${files.length} files`;
  }

  const topSymbols = symbols.slice(0, 3);
  if (topSymbols.length > 0) {
    const verb = added && !modified && !deleted ? "introducing" : "touching";
    return `${actionText}, ${verb} ${joinNatural(topSymbols)}.`;
  }

  if (files.length > 1 && files.length <= 3) {
    const names = files.map((f) => f.path.split("/").pop() || f.path);
    return `${actionText} (${joinNatural(names)}).`;
  }

  return `${actionText}.`;
}

/**
 * Build a narrative Guide walkthrough from `data.files`.
 */
export function buildDiffGuide(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) {
    return {
      chapters: [],
      layers: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const byLayer = new Map();
  for (const file of list) {
    const layer = classifyFileLayer(file.path);
    if (!byLayer.has(layer.key)) byLayer.set(layer.key, { layer, files: [] });
    byLayer.get(layer.key).files.push(file);
  }

  const orderedLayerGroups = ARCHITECTURE_LAYERS
    .filter((l) => byLayer.has(l.key))
    .map((l) => byLayer.get(l.key));

  let rawChapters;
  if (orderedLayerGroups.length === 1 && list.length >= 4) {
    rawChapters = subgroupSingleLayer(orderedLayerGroups[0].layer, orderedLayerGroups[0].files);
  } else {
    rawChapters = orderedLayerGroups.map((g) => ({
      layer: g.layer,
      title: g.layer.title,
      files: g.files,
    }));
  }

  let totalAdditions = 0;
  let totalDeletions = 0;

  const chapters = rawChapters.map((raw, idx) => {
    const index = idx + 1;
    const id = `chapter-${index}`;
    let additions = 0;
    let deletions = 0;
    const symbols = [];
    const seenSymbols = new Set();

    for (const f of raw.files) {
      additions += f.additions || 0;
      deletions += f.deletions || 0;
      for (const sym of extractChangedSymbols(f, 4)) {
        if (!seenSymbols.has(sym) && symbols.length < 5) {
          seenSymbols.add(sym);
          symbols.push(sym);
        }
      }
    }
    totalAdditions += additions;
    totalDeletions += deletions;

    return {
      id,
      index,
      title: raw.title,
      summary: summarizeChapter(raw.files, symbols),
      layer: raw.layer.title,
      layerKey: raw.layer.key,
      symbols,
      additions,
      deletions,
      files: raw.files,
    };
  });

  // Visual Flow Diagram data: ordered list of touched architectural layers.
  // Each points to the first chapter in that layer so clicking a flow node scrolls there.
  const firstChapterByLayer = new Map();
  for (const ch of chapters) {
    if (!firstChapterByLayer.has(ch.layerKey)) firstChapterByLayer.set(ch.layerKey, ch.id);
  }

  const layers = orderedLayerGroups.map(({ layer, files: layerFiles }) => {
    let additions = 0;
    let deletions = 0;
    for (const f of layerFiles) {
      additions += f.additions || 0;
      deletions += f.deletions || 0;
    }
    return {
      key: layer.key,
      title: layer.title,
      shortTitle: layer.shortTitle,
      chapterId: firstChapterByLayer.get(layer.key) || chapters[0]?.id || "chapter-1",
      fileCount: layerFiles.length,
      additions,
      deletions,
    };
  });

  return {
    chapters,
    layers,
    totalFiles: list.length,
    totalAdditions,
    totalDeletions,
  };
}
