package com.sse.vault.updater

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.util.Base64
import java.io.File
import java.io.FileInputStream
import java.math.BigInteger
import java.security.MessageDigest

/**
 * Cryptographic & APK verification utilities for SSE Vault native updates.
 *
 * Includes a self-contained RFC 8032 Ed25519 signature verifier using Java BigInteger
 * so manifest verification works identically across Android API 24 through API 35+
 * with zero third-party dependencies.
 */
object SseManifestVerifier {
    private val P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
    private val L = BigInteger.ONE.shiftLeft(252).add(BigInteger("27742317777372353535851937790883648493"))
    private val D = BigInteger("-121665").multiply(BigInteger("121666").modInverse(P)).mod(P)
    private val I_CONST = BigInteger.valueOf(2).modPow(P.subtract(BigInteger.ONE).divide(BigInteger.valueOf(4)), P)
    private val BY = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P)
    private val BX = recoverX(BY, false) ?: throw IllegalStateException("Ed25519 base point init failed")

    private data class Point(val x: BigInteger, val y: BigInteger, val z: BigInteger, val t: BigInteger)

    private val BASE_POINT = Point(BX, BY, BigInteger.ONE, BX.multiply(BY).mod(P))
    private val IDENTITY = Point(BigInteger.ZERO, BigInteger.ONE, BigInteger.ONE, BigInteger.ZERO)

    private fun recoverX(y: BigInteger, signBit: Boolean): BigInteger? {
        if (y >= P) return null
        val y2 = y.multiply(y).mod(P)
        val u = y2.subtract(BigInteger.ONE).mod(P)
        val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
        val v3 = v.pow(3).mod(P)
        val v7 = v3.multiply(v3).mod(P).multiply(v).mod(P)
        var x = u.multiply(v3).mod(P).multiply(
            u.multiply(v7).mod(P).modPow(P.subtract(BigInteger.valueOf(5)).divide(BigInteger.valueOf(8)), P)
        ).mod(P)

        val check = v.multiply(x.multiply(x).mod(P)).mod(P)
        if (check != u) {
            if (check == u.negate().mod(P)) {
                x = x.multiply(I_CONST).mod(P)
            } else {
                return null
            }
        }
        if (x == BigInteger.ZERO && signBit) return null
        if (x.testBit(0) != signBit) x = P.subtract(x)
        return x
    }

    private fun pointAdd(a: Point, b: Point): Point {
        val aVal = a.y.subtract(a.x).multiply(b.y.subtract(b.x)).mod(P)
        val bVal = a.y.add(a.x).multiply(b.y.add(b.x)).mod(P)
        val cVal = a.t.multiply(BigInteger.valueOf(2)).multiply(D).multiply(b.t).mod(P)
        val dVal = a.z.multiply(BigInteger.valueOf(2)).multiply(b.z).mod(P)
        val eVal = bVal.subtract(aVal).mod(P)
        val fVal = dVal.subtract(cVal).mod(P)
        val gVal = dVal.add(cVal).mod(P)
        val hVal = bVal.add(aVal).mod(P)
        return Point(
            eVal.multiply(fVal).mod(P),
            gVal.multiply(hVal).mod(P),
            fVal.multiply(gVal).mod(P),
            eVal.multiply(hVal).mod(P)
        )
    }

    private fun scalarMul(point: Point, scalar: BigInteger): Point {
        var r = IDENTITY
        var q = point
        var k = scalar
        while (k > BigInteger.ZERO) {
            if (k.testBit(0)) r = pointAdd(r, q)
            q = pointAdd(q, q)
            k = k.shiftRight(1)
        }
        return r
    }

    private fun decodePoint(bytes: ByteArray): Point? {
        if (bytes.size != 32) return null
        val copy = bytes.copyOf()
        val signBit = (copy[31].toInt() and 0x80) != 0
        copy[31] = (copy[31].toInt() and 0x7F).toByte()
        val y = littleEndianToBigInt(copy)
        val x = recoverX(y, signBit) ?: return null
        return Point(x, y, BigInteger.ONE, x.multiply(y).mod(P))
    }

    private fun pointsEqual(a: Point, b: Point): Boolean {
        val x1 = a.x.multiply(b.z).mod(P)
        val x2 = b.x.multiply(a.z).mod(P)
        val y1 = a.y.multiply(b.z).mod(P)
        val y2 = b.y.multiply(a.z).mod(P)
        return x1 == x2 && y1 == y2
    }

    private fun littleEndianToBigInt(bytes: ByteArray): BigInteger {
        val rev = ByteArray(bytes.size)
        for (i in bytes.indices) rev[i] = bytes[bytes.size - 1 - i]
        return BigInteger(1, rev)
    }

    private fun extractRawPublicKey(publicKeyInput: String): ByteArray {
        val cleaned = publicKeyInput
            .replace("-----BEGIN PUBLIC KEY-----", "")
            .replace("-----END PUBLIC KEY-----", "")
            .replace("\\s+".toRegex(), "")
        val decoded = Base64.decode(cleaned, Base64.DEFAULT)
        return when {
            decoded.size == 32 -> decoded
            decoded.size > 32 -> decoded.copyOfRange(decoded.size - 32, decoded.size)
            else -> throw IllegalArgumentException("Invalid Ed25519 public key length (${decoded.size} bytes).")
        }
    }

    /** Verify an RFC 8032 Ed25519 signature over canonical UTF-8 manifest JSON bytes. */
    fun verifyEd25519(
        canonicalPayloadUtf8: String,
        signatureBase64: String,
        publicKeyBase64OrPem: String
    ): Boolean {
        return try {
            val pubBytes = extractRawPublicKey(publicKeyBase64OrPem)
            val sigBytes = Base64.decode(signatureBase64.trim(), Base64.DEFAULT)
            if (sigBytes.size != 64) return false

            val rBytes = sigBytes.copyOfRange(0, 32)
            val sBytes = sigBytes.copyOfRange(32, 64)
            val s = littleEndianToBigInt(sBytes)
            if (s >= L) return false

            val rPoint = decodePoint(rBytes) ?: return false
            val aPoint = decodePoint(pubBytes) ?: return false

            val msgBytes = canonicalPayloadUtf8.toByteArray(Charsets.UTF_8)
            val sha512 = MessageDigest.getInstance("SHA-512")
            sha512.update(rBytes)
            sha512.update(pubBytes)
            sha512.update(msgBytes)
            val k = littleEndianToBigInt(sha512.digest()).mod(L)

            val lhs = scalarMul(BASE_POINT, s)
            val rhs = pointAdd(rPoint, scalarMul(aPoint, k))
            pointsEqual(lhs, rhs)
        } catch (_: Exception) {
            false
        }
    }

    fun sha256File(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(64 * 1024)
        FileInputStream(file).use { fis ->
            while (true) {
                val n = fis.read(buf)
                if (n <= 0) break
                md.update(buf, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    @Suppress("DEPRECATION")
    fun extractSigningCertSha256(pkgInfo: PackageInfo?): String? {
        if (pkgInfo == null) return null
        val rawCerts: Array<android.content.pm.Signature>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val signingInfo = pkgInfo.signingInfo
            if (signingInfo != null) {
                if (signingInfo.hasMultipleSigners()) signingInfo.apkContentsSigners
                else signingInfo.signingCertificateHistory
            } else {
                pkgInfo.signatures
            }
        } else {
            pkgInfo.signatures
        }
        val first = rawCerts?.firstOrNull() ?: return null
        val digest = MessageDigest.getInstance("SHA-256").digest(first.toByteArray())
        return digest.joinToString("") { "%02x".format(it.toInt() and 0xFF) }
    }

    @Suppress("DEPRECATION")
    fun getInstalledPackageInfo(context: Context): PackageInfo {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(flags.toLong())
            )
        } else {
            context.packageManager.getPackageInfo(context.packageName, flags)
        }
    }

    @Suppress("DEPRECATION")
    fun getArchivePackageInfo(context: Context, apkPath: String): PackageInfo? {
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES
        } else {
            PackageManager.GET_SIGNATURES
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageArchiveInfo(
                apkPath,
                PackageManager.PackageInfoFlags.of(flags.toLong())
            )
        } else {
            context.packageManager.getPackageArchiveInfo(apkPath, flags)
        }
    }

    @Suppress("DEPRECATION")
    fun getVersionCode(pkgInfo: PackageInfo): Long {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
        } else {
            pkgInfo.versionCode.toLong()
        }
    }
}
