#!/usr/bin/env node
/**
 * Binary differential APK patch generator, applier, and verifier (SSEDIFF1).
 *
 * Produces deterministic, gzip-compressed binary patches between a previously
 * released SIGNED APK (base) and a newly built SIGNED APK (target).
 *
 * Format (SSEDIFF1):
 *   Header (90 bytes, uncompressed):
 *     [0..7]   ASCII magic "SSEDIFF1" (8 bytes)
 *     [8]      formatVersion = 1 (uint8)
 *     [9]      flags = 1 (bit 0 = gzip-compressed instruction stream, uint8)
 *     [10..17] baseSize (uint64 big-endian)
 *     [18..25] targetSize (uint64 big-endian)
 *     [26..57] baseSha256 (32 raw bytes)
 *     [58..89] targetSha256 (32 raw bytes)
 *   Body (gzip-compressed stream of opcodes):
 *     0x01 OP_COPY: baseOffset (uint64 BE) + length (uint32 BE)
 *     0x02 OP_ADD:  length (uint32 BE) + literal bytes[length]
 *     0x03 OP_DIFF: baseOffset (uint64 BE) + length (uint32 BE) + diff bytes[length]
 *                   where target[i] = (base[baseOffset + i] + diff[i]) & 0xFF
 *     0x00 OP_END:  terminates stream
 *
 * Zero external dependencies (Node.js 18+ built-in zlib/crypto/fs).
 * Mirror implementation on Android: mobile/plugins/updater-android/SseDiffPatcher.kt
 *
 * CLI:
 *   node scripts/release/apk-diff.mjs generate --base old.apk --target new.apk --out patch.ssediff \
 *     [--min-savings-percent 15] [--meta-out patch-meta.json]
 *   node scripts/release/apk-diff.mjs apply --base old.apk --patch patch.ssediff --out rebuilt.apk
 *   node scripts/release/apk-diff.mjs verify --base old.apk --patch patch.ssediff --target new.apk
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { parseArgs } from "./lib.mjs";

export const PATCH_MAGIC = Buffer.from("SSEDIFF1", "ascii");
export const PATCH_ALGORITHM = "ssediff-v1";
export const PATCH_FORMAT_VERSION = 1;
export const HEADER_SIZE = 90;

const FLAG_GZIP = 0x01;
const OP_END = 0x00;
const OP_COPY = 0x01;
const OP_ADD = 0x02;
const OP_DIFF = 0x03;

const BLOCK_SIZE = 64;
const MIN_MATCH_LEN = 48;
const MAX_DIFF_GAP = 4096;

function sha256Buf(buf) {
  return createHash("sha256").update(buf).digest();
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Fast 64-bit FNV-1a-style 32-bit fingerprint of a BLOCK_SIZE slice for O(N) indexing. */
function hashBlock(buf, offset) {
  let h = 0x811c9dc5;
  const end = offset + BLOCK_SIZE;
  for (let i = offset; i < end; i++) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function blocksEqual(a, aOff, b, bOff, len) {
  for (let i = 0; i < len; i++) {
    if (a[aOff + i] !== b[bOff + i]) return false;
  }
  return true;
}

/**
 * Build a compact hash table of non-overlapping BLOCK_SIZE anchors in `base`.
 * Stores up to 4 candidate offsets per hash bucket to stay fast and bounded in RAM.
 */
function indexBase(base) {
  const table = new Map();
  const limit = base.length - BLOCK_SIZE;
  for (let off = 0; off <= limit; off += BLOCK_SIZE) {
    const h = hashBlock(base, off);
    const prev = table.get(h);
    if (prev === undefined) {
      table.set(h, off);
    } else if (typeof prev === "number") {
      table.set(h, [prev, off]);
    } else if (prev.length < 4) {
      prev.push(off);
    }
  }
  return table;
}

/**
 * Encode `base -> target` into an SSEDIFF1 binary buffer.
 */
export function createDiffBuffer(base, target) {
  const baseBuf = Buffer.isBuffer(base) ? base : Buffer.from(base);
  const targetBuf = Buffer.isBuffer(target) ? target : Buffer.from(target);

  const ops = [];
  const baseIndex = baseBuf.length >= BLOCK_SIZE ? indexBase(baseBuf) : new Map();

  let tPos = 0;
  let literalStart = 0;
  let lastBaseEnd = -1;

  const flushLiterals = (endPos, nextBaseStart) => {
    const gapLen = endPos - literalStart;
    if (gapLen <= 0) return;

    // If the gap sits cleanly between two aligned copy regions of the same length,
    // emit OP_DIFF (BSDiff-style byte delta) which compresses dramatically better under gzip.
    if (
      lastBaseEnd >= 0 &&
      nextBaseStart >= 0 &&
      nextBaseStart - lastBaseEnd === gapLen &&
      gapLen <= MAX_DIFF_GAP &&
      lastBaseEnd + gapLen <= baseBuf.length
    ) {
      const diff = Buffer.allocUnsafe(gapLen);
      for (let i = 0; i < gapLen; i++) {
        diff[i] = (targetBuf[literalStart + i] - baseBuf[lastBaseEnd + i]) & 0xff;
      }
      ops.push({ op: OP_DIFF, baseOffset: lastBaseEnd, data: diff });
    } else {
      ops.push({ op: OP_ADD, data: targetBuf.subarray(literalStart, endPos) });
    }
    literalStart = endPos;
  };

  while (tPos <= targetBuf.length - BLOCK_SIZE) {
    const h = hashBlock(targetBuf, tPos);
    const entry = baseIndex.get(h);
    if (entry === undefined) {
      tPos += 1;
      continue;
    }

    const candidates = typeof entry === "number" ? [entry] : entry;
    let bestBase = -1;
    let bestBack = 0;
    let bestFwd = 0;

    for (let c = 0; c < candidates.length; c++) {
      const bOff = candidates[c];
      if (!blocksEqual(baseBuf, bOff, targetBuf, tPos, BLOCK_SIZE)) continue;

      // Extend backward up to literalStart
      let back = 0;
      const maxBack = Math.min(tPos - literalStart, bOff);
      while (back < maxBack && baseBuf[bOff - back - 1] === targetBuf[tPos - back - 1]) {
        back++;
      }

      // Extend forward as far as bytes match
      let fwd = BLOCK_SIZE;
      const maxFwd = Math.min(targetBuf.length - tPos, baseBuf.length - bOff);
      while (fwd < maxFwd && baseBuf[bOff + fwd] === targetBuf[tPos + fwd]) {
        fwd++;
      }

      if (back + fwd > bestBack + bestFwd) {
        bestBase = bOff - back;
        bestBack = back;
        bestFwd = fwd;
      }
    }

    const totalLen = bestBack + bestFwd;
    if (bestBase >= 0 && totalLen >= MIN_MATCH_LEN) {
      const matchTargetStart = tPos - bestBack;
      flushLiterals(matchTargetStart, bestBase);
      ops.push({ op: OP_COPY, baseOffset: bestBase, length: totalLen });
      tPos = matchTargetStart + totalLen;
      literalStart = tPos;
      lastBaseEnd = bestBase + totalLen;
    } else {
      tPos += 1;
    }
  }

  flushLiterals(targetBuf.length, -1);

  // Serialize opcodes into raw instruction stream
  const chunks = [];
  for (const item of ops) {
    if (item.op === OP_COPY) {
      const hdr = Buffer.allocUnsafe(13);
      hdr.writeUInt8(OP_COPY, 0);
      hdr.writeBigUInt64BE(BigInt(item.baseOffset), 1);
      hdr.writeUInt32BE(item.length, 9);
      chunks.push(hdr);
    } else if (item.op === OP_ADD) {
      const hdr = Buffer.allocUnsafe(5);
      hdr.writeUInt8(OP_ADD, 0);
      hdr.writeUInt32BE(item.data.length, 1);
      chunks.push(hdr, item.data);
    } else if (item.op === OP_DIFF) {
      const hdr = Buffer.allocUnsafe(13);
      hdr.writeUInt8(OP_DIFF, 0);
      hdr.writeBigUInt64BE(BigInt(item.baseOffset), 1);
      hdr.writeUInt32BE(item.data.length, 9);
      chunks.push(hdr, item.data);
    }
  }
  chunks.push(Buffer.from([OP_END]));

  const rawStream = Buffer.concat(chunks);
  const compressed = gzipSync(rawStream, { level: 9 });

  const header = Buffer.alloc(HEADER_SIZE);
  PATCH_MAGIC.copy(header, 0);
  header.writeUInt8(PATCH_FORMAT_VERSION, 8);
  header.writeUInt8(FLAG_GZIP, 9);
  header.writeBigUInt64BE(BigInt(baseBuf.length), 10);
  header.writeBigUInt64BE(BigInt(targetBuf.length), 18);
  sha256Buf(baseBuf).copy(header, 26);
  sha256Buf(targetBuf).copy(header, 58);

  return Buffer.concat([header, compressed]);
}

/** Parse and validate the 90-byte SSEDIFF1 header. */
export function parsePatchHeader(patchBuf) {
  if (!Buffer.isBuffer(patchBuf) || patchBuf.length < HEADER_SIZE) {
    throw new Error("Patch file is truncated or too small to contain an SSEDIFF1 header");
  }
  if (!patchBuf.subarray(0, 8).equals(PATCH_MAGIC)) {
    throw new Error("Invalid patch magic header (expected SSEDIFF1)");
  }
  const formatVersion = patchBuf.readUInt8(8);
  if (formatVersion !== PATCH_FORMAT_VERSION) {
    throw new Error(`Unsupported patch format version: ${formatVersion}`);
  }
  const flags = patchBuf.readUInt8(9);
  if ((flags & ~FLAG_GZIP) !== 0) {
    throw new Error(`Unsupported patch flags: 0x${flags.toString(16)}`);
  }
  const baseSize = Number(patchBuf.readBigUInt64BE(10));
  const targetSize = Number(patchBuf.readBigUInt64BE(18));
  const baseSha256 = patchBuf.subarray(26, 58).toString("hex");
  const targetSha256 = patchBuf.subarray(58, 90).toString("hex");
  return {
    algorithm: PATCH_ALGORITHM,
    formatVersion,
    gzip: (flags & FLAG_GZIP) !== 0,
    baseSize,
    targetSize,
    baseSha256,
    targetSha256,
  };
}

/**
 * Apply an SSEDIFF1 patch buffer to a base APK buffer and verify SHA-256 of both base and target.
 */
export function applyDiffBuffer(base, patch) {
  const baseBuf = Buffer.isBuffer(base) ? base : Buffer.from(base);
  const patchBuf = Buffer.isBuffer(patch) ? patch : Buffer.from(patch);

  const hdr = parsePatchHeader(patchBuf);
  if (baseBuf.length !== hdr.baseSize) {
    throw new Error(`Base APK size mismatch (installed=${baseBuf.length}, expected=${hdr.baseSize})`);
  }
  const actualBaseSha = sha256Hex(baseBuf);
  if (actualBaseSha !== hdr.baseSha256) {
    throw new Error(`Base APK SHA-256 mismatch (installed=${actualBaseSha}, expected=${hdr.baseSha256})`);
  }

  let stream;
  try {
    const payload = patchBuf.subarray(HEADER_SIZE);
    stream = hdr.gzip ? gunzipSync(payload) : payload;
  } catch (e) {
    throw new Error(`Failed to decompress patch stream: ${e.message}`);
  }

  const out = Buffer.allocUnsafe(hdr.targetSize);
  let sPos = 0;
  let oPos = 0;
  let sawEnd = false;

  while (sPos < stream.length) {
    const op = stream.readUInt8(sPos++);
    if (op === OP_END) {
      sawEnd = true;
      break;
    } else if (op === OP_COPY) {
      if (sPos + 12 > stream.length) throw new Error("Truncated OP_COPY instruction");
      const baseOff = Number(stream.readBigUInt64BE(sPos));
      const len = stream.readUInt32BE(sPos + 8);
      sPos += 12;
      if (baseOff < 0 || baseOff + len > baseBuf.length) {
        throw new Error(`OP_COPY out of base bounds (offset=${baseOff}, len=${len})`);
      }
      if (oPos + len > hdr.targetSize) {
        throw new Error(`OP_COPY exceeds target size (out=${oPos}, len=${len}, target=${hdr.targetSize})`);
      }
      baseBuf.copy(out, oPos, baseOff, baseOff + len);
      oPos += len;
    } else if (op === OP_ADD) {
      if (sPos + 4 > stream.length) throw new Error("Truncated OP_ADD instruction");
      const len = stream.readUInt32BE(sPos);
      sPos += 4;
      if (sPos + len > stream.length) throw new Error("Truncated OP_ADD literal bytes");
      if (oPos + len > hdr.targetSize) throw new Error("OP_ADD exceeds target size");
      stream.copy(out, oPos, sPos, sPos + len);
      sPos += len;
      oPos += len;
    } else if (op === OP_DIFF) {
      if (sPos + 12 > stream.length) throw new Error("Truncated OP_DIFF instruction");
      const baseOff = Number(stream.readBigUInt64BE(sPos));
      const len = stream.readUInt32BE(sPos + 8);
      sPos += 12;
      if (sPos + len > stream.length) throw new Error("Truncated OP_DIFF delta bytes");
      if (baseOff < 0 || baseOff + len > baseBuf.length) throw new Error("OP_DIFF out of base bounds");
      if (oPos + len > hdr.targetSize) throw new Error("OP_DIFF exceeds target size");
      for (let i = 0; i < len; i++) {
        out[oPos + i] = (baseBuf[baseOff + i] + stream[sPos + i]) & 0xff;
      }
      sPos += len;
      oPos += len;
    } else {
      throw new Error(`Unknown patch opcode: 0x${op.toString(16)}`);
    }
  }

  if (!sawEnd) {
    throw new Error("Patch stream ended without OP_END terminator");
  }
  if (oPos !== hdr.targetSize) {
    throw new Error(`Reconstructed APK size mismatch (got=${oPos}, expected=${hdr.targetSize})`);
  }

  const actualTargetSha = sha256Hex(out);
  if (actualTargetSha !== hdr.targetSha256) {
    throw new Error(`Reconstructed APK SHA-256 mismatch (got=${actualTargetSha}, expected=${hdr.targetSha256})`);
  }

  return out;
}

/**
 * Evaluate whether a generated patch provides a meaningful download-size benefit
 * over downloading the full APK.
 */
export function evaluatePatchBenefit(patchSizeBytes, fullApkSizeBytes, minSavingsPercent = 15) {
  if (!Number.isFinite(fullApkSizeBytes) || fullApkSizeBytes <= 0) {
    return { beneficial: false, savingsBytes: 0, savingsPercent: 0, reason: "Invalid full APK size" };
  }
  if (!Number.isFinite(patchSizeBytes) || patchSizeBytes <= 0) {
    return { beneficial: false, savingsBytes: 0, savingsPercent: 0, reason: "Invalid patch size" };
  }
  const savingsBytes = fullApkSizeBytes - patchSizeBytes;
  const savingsPercent = Number(((savingsBytes / fullApkSizeBytes) * 100).toFixed(2));
  const beneficial = savingsBytes > 0 && savingsPercent >= minSavingsPercent;
  return {
    beneficial,
    savingsBytes: Math.max(0, savingsBytes),
    savingsPercent: Math.max(0, savingsPercent),
    minSavingsPercent,
    reason: beneficial
      ? `Patch saves ${savingsPercent}% (${savingsBytes} bytes) vs full APK`
      : `Patch savings (${savingsPercent}%) below threshold (${minSavingsPercent}%); distribute full APK`,
  };
}

/**
 * Full pipeline helper: generate patch on disk, reconstruct in a clean temp directory,
 * verify byte-for-byte equality and SHA-256 hashes, and evaluate size benefit.
 */
export function generateAndVerifyPatch({
  basePath,
  targetPath,
  outPatchPath,
  minSavingsPercent = 15,
}) {
  const baseBuf = readFileSync(basePath);
  const targetBuf = readFileSync(targetPath);

  const patchBuf = createDiffBuffer(baseBuf, targetBuf);
  writeFileSync(outPatchPath, patchBuf);

  // Clean-environment reconstruction verification
  const verifyDir = mkdtempSync(join(tmpdir(), "sse-diff-verify-"));
  try {
    const reconstructedPath = join(verifyDir, "reconstructed.apk");
    const rebuilt = applyDiffBuffer(readFileSync(basePath), readFileSync(outPatchPath));
    writeFileSync(reconstructedPath, rebuilt);

    const exactMatch = rebuilt.equals(targetBuf);
    if (!exactMatch) {
      throw new Error("Reconstructed APK is not byte-for-byte identical to target APK");
    }

    const baseSha256 = sha256Hex(baseBuf);
    const targetSha256 = sha256Hex(targetBuf);
    const patchSha256 = sha256Hex(patchBuf);
    const benefit = evaluatePatchBenefit(patchBuf.length, targetBuf.length, minSavingsPercent);

    return {
      algorithm: PATCH_ALGORITHM,
      formatVersion: PATCH_FORMAT_VERSION,
      baseFilename: basename(basePath),
      targetFilename: basename(targetPath),
      patchFilename: basename(outPatchPath),
      baseSizeBytes: baseBuf.length,
      targetSizeBytes: targetBuf.length,
      patchSizeBytes: patchBuf.length,
      baseSha256,
      targetSha256,
      patchSha256,
      verifiedExactMatch: true,
      ...benefit,
    };
  } finally {
    rmSync(verifyDir, { recursive: true, force: true });
  }
}

/* ------------------------------------ CLI ------------------------------------ */
async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  if (cmd === "generate") {
    if (!args.base || !args.target || !args.out) {
      console.error("Usage: apk-diff.mjs generate --base <old.apk> --target <new.apk> --out <patch.ssediff>");
      process.exit(2);
    }
    const minSavings = args["min-savings-percent"] != null ? Number(args["min-savings-percent"]) : 15;
    const meta = generateAndVerifyPatch({
      basePath: args.base,
      targetPath: args.target,
      outPatchPath: args.out,
      minSavingsPercent: Number.isFinite(minSavings) ? minSavings : 15,
    });
    if (args["meta-out"]) {
      writeFileSync(args["meta-out"], JSON.stringify(meta, null, 2) + "\n");
    }
    console.log(JSON.stringify(meta, null, 2));
    return;
  }

  if (cmd === "apply") {
    if (!args.base || !args.patch || !args.out) {
      console.error("Usage: apk-diff.mjs apply --base <old.apk> --patch <patch.ssediff> --out <rebuilt.apk>");
      process.exit(2);
    }
    const rebuilt = applyDiffBuffer(readFileSync(args.base), readFileSync(args.patch));
    writeFileSync(args.out, rebuilt);
    console.log(`Reconstructed ${args.out} (${rebuilt.length} bytes, sha256=${sha256Hex(rebuilt)}).`);
    return;
  }

  if (cmd === "verify") {
    if (!args.base || !args.patch || !args.target) {
      console.error("Usage: apk-diff.mjs verify --base <old.apk> --patch <patch.ssediff> --target <new.apk>");
      process.exit(2);
    }
    const targetBuf = readFileSync(args.target);
    const rebuilt = applyDiffBuffer(readFileSync(args.base), readFileSync(args.patch));
    if (!rebuilt.equals(targetBuf)) {
      console.error("Verification FAILED: reconstructed APK does not match target APK byte-for-byte.");
      process.exit(1);
    }
    console.log(`Verified exact byte-for-byte reconstruction (${rebuilt.length} bytes, sha256=${sha256Hex(rebuilt)}).`);
    return;
  }

  console.error("Usage: apk-diff.mjs generate|apply|verify ...");
  process.exit(2);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
