// Only inline raster data from tool results. Never open a filename or fetch
// a URL supplied by an agent. Polls carry the locator and dimensions only.
import { createHash } from "node:crypto";

export const MAX_RESULT_BYTES = 32 * 1024 * 1024;
const MAX_BASE64 = 16 * 1024 * 1024;
const DATA = /^data:(image\/(?:png|jpeg|gif|webp));base64,/;

function dimensions(bytes, mime) {
  if (mime === "image/png") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (mime === "image/gif") return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  if (mime === "image/jpeg") {
    // Look only in the bounded prefix. A long EXIF block can put the
    // start-of-frame outside it; let the browser measure those images.
    for (let i = 2; i + 9 < bytes.length && bytes[i] === 255;) {
      const marker = bytes[i + 1];
      if ([0xc0, 0xc1, 0xc2].includes(marker)) return [bytes.readUInt16BE(i + 7), bytes.readUInt16BE(i + 5)];
      if (marker === 0xda) break;
      i += 2 + bytes.readUInt16BE(i + 2);
    }
  }
  return [];
}

function imagePart(part) {
  let mime, data;
  if (part?.type === "image" && part.source?.type === "base64") {
    mime = part.source.media_type;
    data = part.source.data;
  } else if (part?.type === "input_image" || part?.type === "file") {
    const url = part.type === "file" ? part.url : part.image_url;
    const head = typeof url === "string" && DATA.exec(url);
    if (!head) return null;
    mime = head[1];
    data = url.slice(head[0].length);
  }
  if (typeof data !== "string" || data.length > MAX_BASE64 || data.length < 32) return null;
  const bytes = Buffer.from(data.slice(0, 4096), "base64");
  if (bytes.length < 24) return null;
  const type = bytes.toString("latin1", 0, 4);
  if (!(mime === "image/png" && type === "\x89PNG" ||
        mime === "image/jpeg" && bytes.readUInt16BE(0) === 0xffd8 ||
        mime === "image/gif" && type === "GIF8" ||
        mime === "image/webp" && type === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")) return null;
  const [width, height] = dimensions(bytes, mime);
  const digest = createHash("sha256").update(data).digest("base64url");
  return { mime, data, digest, width, height };
}

// offset and length address one result line in the run's logical history,
// including the inherited segments of a Codex branch. OpenCode uses a
// message id instead. The digest rejects stale references after an edit.
export function attachToolImages(tool, parts, { line, offset, messageId }) {
  if (!Array.isArray(parts)) return parts;
  let location = messageId;
  const kept = [];
  for (const part of parts) {
    const image = imagePart(part);
    if (!image) {
      kept.push(part);
      continue;
    }
    if (!location) {
      const length = Buffer.byteLength(line);
      if (length > MAX_RESULT_BYTES) return parts;
      location = offset + "-" + length;
    }
    const { mime, digest, width, height } = image;
    (tool.images ??= []).push({ id: location + "." + digest, mime, ...(width && height ? { width, height } : {}) });
  }
  return kept;
}

export function findToolImage(parts, digest) {
  for (const part of parts) {
    const image = imagePart(part);
    if (image?.digest === digest) return { mime: image.mime, data: image.data };
  }
  return null;
}
