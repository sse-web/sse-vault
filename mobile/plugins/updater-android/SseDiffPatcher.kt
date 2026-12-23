package com.sse.vault.updater

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.zip.GZIPInputStream

/**
 * Streaming SSEDIFF1 binary differential patch applier for Android.
 *
 * Mirrors scripts/release/apk-diff.mjs byte-for-byte:
 *   Header (90 bytes):
 *     [0..7]   "SSEDIFF1"
 *     [8]      formatVersion = 1
 *     [9]      flags (bit 0 = gzip)
 *     [10..17] baseSize (uint64 BE)
 *     [18..25] targetSize (uint64 BE)
 *     [26..57] baseSha256 (32 bytes)
 *     [58..89] targetSha256 (32 bytes)
 *   Opcodes:
 *     0x00 OP_END
 *     0x01 OP_COPY (baseOffset: uint64 BE, length: uint32 BE)
 *     0x02 OP_ADD  (length: uint32 BE, literal[length])
 *     0x03 OP_DIFF (baseOffset: uint64 BE, length: uint32 BE, diff[length])
 */
object SseDiffPatcher {
    private val MAGIC = "SSEDIFF1".toByteArray(Charsets.US_ASCII)
    private const val FORMAT_VERSION = 1
    private const val FLAG_GZIP = 0x01
    private const val HEADER_SIZE = 90
    private const val OP_END = 0x00
    private const val OP_COPY = 0x01
    private const val OP_ADD = 0x02
    private const val OP_DIFF = 0x03
    private const val CHUNK_SIZE = 64 * 1024

    data class PatchResult(
        val outputPath: String,
        val targetSha256: String,
        val sizeBytes: Long
    )

    fun applyPatch(
        baseApk: File,
        patchFile: File,
        outputApk: File,
        expectedBaseSha256: String?,
        expectedPatchSha256: String?,
        expectedTargetSha256: String?,
        onProgress: (phase: String, progress: Double) -> Unit
    ): PatchResult {
        if (!baseApk.exists() || baseApk.length() <= 0L) {
            throw IOException("Installed base APK is missing or unreadable.")
        }
        if (!patchFile.exists() || patchFile.length() < HEADER_SIZE) {
            throw IOException("Differential patch file is missing or truncated.")
        }

        // 1. Verify patch file SHA-256 if provided
        onProgress("verifying_patch", 0.05)
        if (!expectedPatchSha256.isNullOrBlank()) {
            val actualPatchSha = SseManifestVerifier.sha256File(patchFile)
            if (!actualPatchSha.equals(expectedPatchSha256.trim(), ignoreCase = true)) {
                throw SecurityException("Patch SHA-256 mismatch (expected $expectedPatchSha256, got $actualPatchSha).")
            }
        }

        // 2. Read & validate 90-byte SSEDIFF1 header
        val header = ByteArray(HEADER_SIZE)
        FileInputStream(patchFile).use { fis ->
            val read = readFully(fis, header, 0, HEADER_SIZE)
            if (read != HEADER_SIZE) throw IOException("Truncated SSEDIFF1 header.")
        }
        for (i in MAGIC.indices) {
            if (header[i] != MAGIC[i]) {
                throw IOException("Invalid differential patch magic header.")
            }
        }
        val version = header[8].toInt() and 0xFF
        if (version != FORMAT_VERSION) {
            throw IOException("Unsupported differential patch format version: $version")
        }
        val flags = header[9].toInt() and 0xFF
        if ((flags and FLAG_GZIP.inv()) != 0) {
            throw IOException("Unsupported differential patch flags: 0x${flags.toString(16)}")
        }
        val isGzip = (flags and FLAG_GZIP) != 0
        val baseSize = readLongBE(header, 10)
        val targetSize = readLongBE(header, 18)
        val headerBaseSha = bytesToHex(header, 26, 32)
        val headerTargetSha = bytesToHex(header, 58, 32)

        if (!expectedBaseSha256.isNullOrBlank() &&
            !headerBaseSha.equals(expectedBaseSha256.trim(), ignoreCase = true)
        ) {
            throw SecurityException("Patch header base SHA-256 does not match manifest base SHA-256.")
        }
        if (!expectedTargetSha256.isNullOrBlank() &&
            !headerTargetSha.equals(expectedTargetSha256.trim(), ignoreCase = true)
        ) {
            throw SecurityException("Patch header target SHA-256 does not match manifest target SHA-256.")
        }

        // 3. Verify installed base APK size and SHA-256
        onProgress("verifying_base", 0.15)
        if (baseApk.length() != baseSize) {
            throw SecurityException("Installed base APK size mismatch (installed=${baseApk.length()}, expected=$baseSize).")
        }
        val actualBaseSha = SseManifestVerifier.sha256File(baseApk)
        if (!actualBaseSha.equals(headerBaseSha, ignoreCase = true)) {
            throw SecurityException("Installed base APK SHA-256 mismatch.")
        }

        // 4. Reconstruct target APK into atomic temporary file
        val tempFile = File(outputApk.parentFile, "${outputApk.name}.tmp.${System.currentTimeMillis()}")
        var success = false
        try {
            val outDigest = MessageDigest.getInstance("SHA-256")
            var written = 0L
            var lastReported = 0.2
            onProgress("patching", 0.2)

            RandomAccessFile(baseApk, "r").use { baseRaf ->
                FileInputStream(patchFile).use { rawFis ->
                    var skipped = 0L
                    while (skipped < HEADER_SIZE) {
                        val s = rawFis.skip(HEADER_SIZE - skipped)
                        if (s <= 0) throw IOException("Could not skip SSEDIFF1 header.")
                        skipped += s
                    }
                    val bodyStream = if (isGzip) {
                        GZIPInputStream(BufferedInputStream(rawFis, CHUNK_SIZE), CHUNK_SIZE)
                    } else {
                        BufferedInputStream(rawFis, CHUNK_SIZE)
                    }
                    DataInputStream(bodyStream).use { dis ->
                        BufferedOutputStream(FileOutputStream(tempFile), CHUNK_SIZE).use { bos ->
                            val bufA = ByteArray(CHUNK_SIZE)
                            val bufB = ByteArray(CHUNK_SIZE)
                            var sawEnd = false

                            while (true) {
                                val opByte = dis.read()
                                if (opByte < 0) break
                                when (opByte) {
                                    OP_END -> {
                                        sawEnd = true
                                        break
                                    }
                                    OP_COPY -> {
                                        val baseOff = dis.readLong()
                                        val len = dis.readInt().toLong() and 0xFFFFFFFFL
                                        if (baseOff < 0 || baseOff + len > baseSize) {
                                            throw IOException("OP_COPY out of base bounds.")
                                        }
                                        if (written + len > targetSize) {
                                            throw IOException("OP_COPY exceeds target APK size.")
                                        }
                                        baseRaf.seek(baseOff)
                                        var rem = len
                                        while (rem > 0) {
                                            val n = minOf(rem, CHUNK_SIZE.toLong()).toInt()
                                            baseRaf.readFully(bufA, 0, n)
                                            bos.write(bufA, 0, n)
                                            outDigest.update(bufA, 0, n)
                                            rem -= n
                                            written += n
                                        }
                                    }
                                    OP_ADD -> {
                                        val len = dis.readInt().toLong() and 0xFFFFFFFFL
                                        if (written + len > targetSize) {
                                            throw IOException("OP_ADD exceeds target APK size.")
                                        }
                                        var rem = len
                                        while (rem > 0) {
                                            val n = minOf(rem, CHUNK_SIZE.toLong()).toInt()
                                            dis.readFully(bufA, 0, n)
                                            bos.write(bufA, 0, n)
                                            outDigest.update(bufA, 0, n)
                                            rem -= n
                                            written += n
                                        }
                                    }
                                    OP_DIFF -> {
                                        val baseOff = dis.readLong()
                                        val len = dis.readInt().toLong() and 0xFFFFFFFFL
                                        if (baseOff < 0 || baseOff + len > baseSize) {
                                            throw IOException("OP_DIFF out of base bounds.")
                                        }
                                        if (written + len > targetSize) {
                                            throw IOException("OP_DIFF exceeds target APK size.")
                                        }
                                        baseRaf.seek(baseOff)
                                        var rem = len
                                        while (rem > 0) {
                                            val n = minOf(rem, CHUNK_SIZE.toLong()).toInt()
                                            baseRaf.readFully(bufA, 0, n)
                                            dis.readFully(bufB, 0, n)
                                            for (i in 0 until n) {
                                                bufA[i] = ((bufA[i].toInt() + bufB[i].toInt()) and 0xFF).toByte()
                                            }
                                            bos.write(bufA, 0, n)
                                            outDigest.update(bufA, 0, n)
                                            rem -= n
                                            written += n
                                        }
                                    }
                                    else -> throw IOException("Unknown SSEDIFF1 opcode: 0x${opByte.toString(16)}")
                                }

                                if (targetSize > 0) {
                                    val p = 0.2 + 0.7 * (written.toDouble() / targetSize.toDouble())
                                    if (p - lastReported >= 0.03) {
                                        lastReported = p
                                        onProgress("patching", p.coerceIn(0.2, 0.9))
                                    }
                                }
                            }
                            if (!sawEnd) {
                                throw IOException("Differential patch stream ended without OP_END.")
                            }
                            bos.flush()
                        }
                    }
                }
            }

            onProgress("verifying_target", 0.92)
            if (written != targetSize) {
                throw IOException("Reconstructed APK size mismatch (got=$written, expected=$targetSize).")
            }
            val actualTargetSha = bytesToHex(outDigest.digest(), 0, 32)
            if (!actualTargetSha.equals(headerTargetSha, ignoreCase = true)) {
                throw SecurityException("Reconstructed APK SHA-256 verification failed.")
            }

            // Atomic move into final output location
            if (outputApk.exists()) {
                outputApk.delete()
            }
            if (!tempFile.renameTo(outputApk)) {
                tempFile.copyTo(outputApk, overwrite = true)
                tempFile.delete()
            }
            success = true
            onProgress("verifying_apk", 0.98)
            return PatchResult(outputApk.absolutePath, actualTargetSha, written)
        } finally {
            if (!success && tempFile.exists()) {
                tempFile.delete()
            }
        }
    }

    private fun readFully(stream: FileInputStream, buf: ByteArray, offset: Int, len: Int): Int {
        var total = 0
        while (total < len) {
            val n = stream.read(buf, offset + total, len - total)
            if (n < 0) break
            total += n
        }
        return total
    }

    private fun readLongBE(buf: ByteArray, off: Int): Long {
        var v = 0L
        for (i in 0 until 8) {
            v = (v shl 8) or (buf[off + i].toLong() and 0xFFL)
        }
        return v
    }

    private fun bytesToHex(buf: ByteArray, offset: Int, len: Int): String {
        val sb = StringBuilder(len * 2)
        for (i in offset until offset + len) {
            sb.append(String.format("%02x", buf[i].toInt() and 0xFF))
        }
        return sb.toString()
    }
}
