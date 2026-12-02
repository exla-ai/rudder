// Pure diff computation helpers for the Changes panel (diff-panel.js):
// intraline token diffing, side-by-side line pairing, and structured agent
// review prompt formatting. Kept free of DOM imports for direct unit testing.

const TOKENS = /(\s+|[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$])/g;

/**
 * Compute changed character ranges `[start, end)` in `oldText` and `newText`
 * using prefix/suffix trimming + token LCS for intraline highlights.
 */
export function computeIntralineRanges(oldText, newText) {
  if (oldText === newText || !oldText || !newText || oldText.length > 600 || newText.length > 600) {
    return { oldRanges: [], newRanges: [] };
  }
  const a = oldText.match(TOKENS) || [oldText];
  const b = newText.match(TOKENS) || [newText];
  if (a.length * b.length > 14_000) {
    return { oldRanges: [], newRanges: [] };
  }
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const keepA = new Uint8Array(a.length);
  const keepB = new Uint8Array(b.length);
  for (let i = 0; i < start; i += 1) { keepA[i] = 1; keepB[i] = 1; }
  for (let i = endA; i < a.length; i += 1) keepA[i] = 1;
  for (let i = endB; i < b.length; i += 1) keepB[i] = 1;

  const m = midA.length;
  const n = midB.length;
  if (m > 0 && n > 0) {
    const dp = new Uint16Array((m + 1) * (n + 1));
    const w = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * w + j] = midA[i] === midB[j]
          ? dp[(i + 1) * w + (j + 1)] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
      }
    }
    const sharedChars = countUnchangedChars(a, keepA) + dp[0];
    if (sharedChars * 4 < Math.min(oldText.length, newText.length)) {
      return { oldRanges: [], newRanges: [] };
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        keepA[start + i] = 1;
        keepB[start + j] = 1;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }
  return {
    oldRanges: buildCharRanges(a, keepA),
    newRanges: buildCharRanges(b, keepB),
  };
}

function countUnchangedChars(tokens, keep) {
  let sum = 0;
  for (let i = 0; i < tokens.length; i += 1) if (keep[i]) sum += tokens[i].length;
  return sum;
}

function buildCharRanges(tokens, keep) {
  const ranges = [];
  let pos = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const len = tokens[i].length;
    if (!keep[i] && len > 0) {
      const prev = ranges.at(-1);
      if (prev && prev[1] === pos) prev[1] = pos + len;
      else ranges.push([pos, pos + len]);
    }
    pos += len;
  }
  return ranges;
}

/** Annotate adjacent `-` and `+` runs in a hunk with intraline ranges. */
export function annotateHunkIntraline(lines) {
  const out = lines.map((l) => ({ ...l, ranges: null }));
  let i = 0;
  while (i < out.length) {
    if (out[i].kind !== "del") { i += 1; continue; }
    const delStart = i;
    while (i < out.length && out[i].kind === "del") i += 1;
    const addStart = i;
    while (i < out.length && out[i].kind === "add") i += 1;
    const delCount = addStart - delStart;
    const addCount = i - addStart;
    if (delCount > 0 && delCount === addCount && delCount <= 12) {
      for (let k = 0; k < delCount; k += 1) {
        const { oldRanges, newRanges } = computeIntralineRanges(out[delStart + k].text, out[addStart + k].text);
        out[delStart + k].ranges = oldRanges;
        out[addStart + k].ranges = newRanges;
      }
    }
  }
  return out;
}

/** Pair hunk lines into side-by-side rows for Split mode. */
export function pairSplitLines(annotated) {
  const rows = [];
  let i = 0;
  while (i < annotated.length) {
    const line = annotated[i];
    if (line.kind === "ctx") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    if (line.kind === "meta") {
      rows.push({ meta: line });
      i += 1;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < annotated.length && annotated[i].kind === "del") { dels.push(annotated[i]); i += 1; }
    while (i < annotated.length && annotated[i].kind === "add") { adds.push(annotated[i]); i += 1; }
    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({ left: dels[k] || null, right: adds[k] || null });
    }
  }
  return rows;
}

export function formatCommentLoc(c) {
  const prefix = c.side === "old" ? "old " : "";
  if (c.endLine && c.endLine !== c.startLine) return `${prefix}lines ${c.startLine}-${c.endLine}`;
  return `${prefix}line ${c.startLine}`;
}

/** Format inline review comments into a structured prompt for the coding agent. */
export function formatReviewPrompt(comments, scopeLabel = "") {
  const head = scopeLabel && scopeLabel !== "All branch changes" && scopeLabel !== "Working copy"
    ? `Please address these review comments (${scopeLabel}):`
    : "Please address these review comments on the current changes:";
  const blocks = comments.map((c, idx) => {
    const loc = formatCommentLoc(c);
    const snippet = c.snippet ? `\n\`\`\`diff\n${c.snippet}\n\`\`\`` : "";
    return `${idx + 1}. **\`${c.path}\` (${loc})**${snippet}\n${c.body.trim()}`;
  });
  return `${head}\n\n${blocks.join("\n\n")}`;
}
