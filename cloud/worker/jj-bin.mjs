// Packaged `rudder-jj` (jj 0.40 plus Rudder's content-store backend and
// `rudder-overlay` working copy), matching `jjProgram()` in src/util.ts and
// `resolveNativeBinaryPathFrom()` in src/native-binary.ts. `RUDDER_JJ_BIN`
// overrides it; an empty value forces stock `jj` from PATH.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "..", "..");

let defaultCached;

export function rudderJjPath(env = process.env) {
  const override = env?.RUDDER_JJ_BIN;
  if (override !== undefined) {
    return override && isExecutableFile(override) ? override : null;
  }
  const distOverride = String(env?.RUDDER_DIST || "").trim();
  const skipHeaderCheck = env?.RUDDER_SKIP_NATIVE_BINARY_CHECK === "1";
  const canCache = !distOverride && !skipHeaderCheck;
  if (canCache && defaultCached !== undefined) {
    return defaultCached;
  }

  const binaryName = process.platform === "win32" ? "rudder-jj.exe" : "rudder-jj";
  const platformKey = `${process.platform}-${process.arch}`;
  const roots = [
    ...(distOverride ? [path.resolve(distOverride)] : []),
    "/opt/rudder/dist",
    path.join(REPO_ROOT, "dist"),
  ];
  const candidates = [
    ...roots.flatMap((distDir) => [
      path.join(distDir, "native", platformKey, binaryName),
      path.join(distDir, "native", binaryName),
    ]),
    path.join(REPO_ROOT, "target", "release", binaryName),
    path.join(REPO_ROOT, "native", "target", "release", binaryName),
  ];

  let found = null;
  for (const candidate of candidates) {
    if (isExecutableFile(candidate) && isUsableNativeBinary(candidate, skipHeaderCheck)) {
      found = candidate;
      break;
    }
  }
  if (canCache) {
    defaultCached = found;
  }
  return found;
}

export function jjProgram(env = process.env) {
  return rudderJjPath(env) ?? "jj";
}

function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isUsableNativeBinary(file, skipHeaderCheck = false) {
  if (skipHeaderCheck) {
    return true;
  }
  let header;
  let descriptor;
  try {
    descriptor = fs.openSync(file, "r");
    header = Buffer.alloc(4096);
    const length = fs.readSync(descriptor, header, 0, header.length, 0);
    header = header.subarray(0, length);
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
  if (process.platform === "linux") {
    return isElfForArch(header, process.arch);
  }
  if (process.platform === "darwin") {
    return isMachOForArch(header, process.arch);
  }
  if (process.platform === "win32") {
    return header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a;
  }
  return true;
}

function isElfForArch(header, arch) {
  if (header.length < 20 || header[0] !== 0x7f || header[1] !== 0x45 || header[2] !== 0x4c || header[3] !== 0x46) {
    return false;
  }
  const elfClass = header[4];
  const littleEndian = header[5] !== 2;
  const machine = littleEndian ? header.readUInt16LE(18) : header.readUInt16BE(18);
  const expected = elfMachineForArch(arch);
  if (expected === undefined) {
    return true;
  }
  if ((arch === "x64" || arch === "arm64") && elfClass !== 2) {
    return false;
  }
  return machine === expected;
}

function elfMachineForArch(arch) {
  switch (arch) {
    case "x64":
      return 62;
    case "arm64":
      return 183;
    case "arm":
      return 40;
    case "ia32":
      return 3;
    default:
      return undefined;
  }
}

function isMachOForArch(header, arch) {
  if (header.length < 8) {
    return false;
  }
  const expected = machCpuTypeForArch(arch);
  const magicLe = header.readUInt32LE(0);
  const magicBe = header.readUInt32BE(0);
  const thinLe = magicLe === 0xfeedface || magicLe === 0xfeedfacf;
  const thinBe = magicBe === 0xfeedface || magicBe === 0xfeedfacf;
  if (thinLe || thinBe) {
    if (expected === undefined) {
      return true;
    }
    const cpuType = thinLe ? header.readInt32LE(4) : header.readInt32BE(4);
    return cpuType === expected;
  }
  const fatBe = magicBe === 0xcafebabe || magicBe === 0xcafebabf;
  if (fatBe) {
    if (expected === undefined) {
      return true;
    }
    const archCount = Math.min(header.readUInt32BE(4), 32);
    const entrySize = magicBe === 0xcafebabf ? 32 : 20;
    for (let index = 0; index < archCount; index += 1) {
      const offset = 8 + index * entrySize;
      if (header.length < offset + 4) {
        return false;
      }
      if (header.readInt32BE(offset) === expected) {
        return true;
      }
    }
  }
  return false;
}

function machCpuTypeForArch(arch) {
  switch (arch) {
    case "x64":
      return 0x01000007;
    case "arm64":
      return 0x0100000c;
    case "arm":
      return 12;
    case "ia32":
      return 7;
    default:
      return undefined;
  }
}
