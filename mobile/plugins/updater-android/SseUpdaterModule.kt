package com.sse.vault.updater

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.util.concurrent.Executors

class SseUpdaterModule(private val reactCtx: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactCtx) {

    private val worker = Executors.newSingleThreadExecutor()

    override fun getName(): String = "SseUpdater"

    private fun emitProgress(phase: String, progress: Double) {
        try {
            if (!reactCtx.hasActiveReactInstance()) return
            val map = Arguments.createMap().apply {
                putString("phase", phase)
                putDouble("progress", progress)
            }
            reactCtx
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("SseUpdaterPatchProgress", map)
        } catch (_: Exception) {
            // Best-effort UI progress update
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Required for React Native NativeEventEmitter
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Required for React Native NativeEventEmitter
    }

    @ReactMethod
    fun getInstalledAppInfo(promise: Promise) {
        worker.execute {
            try {
                val pkgInfo = SseManifestVerifier.getInstalledPackageInfo(reactCtx)
                val sourceDir = reactCtx.applicationInfo.sourceDir
                val sourceFile = File(sourceDir)
                val apkSha256 = if (sourceFile.exists() && sourceFile.canRead()) {
                    SseManifestVerifier.sha256File(sourceFile)
                } else {
                    ""
                }
                val certSha256 = SseManifestVerifier.extractSigningCertSha256(pkgInfo) ?: ""
                val map = Arguments.createMap().apply {
                    putString("packageName", reactCtx.packageName)
                    putString("versionName", pkgInfo.versionName ?: "")
                    putDouble("versionCode", SseManifestVerifier.getVersionCode(pkgInfo).toDouble())
                    putString("sourceDir", sourceDir)
                    putString("apkSha256", apkSha256)
                    putString("signingCertSha256", certSha256)
                    putInt("androidSdk", Build.VERSION.SDK_INT)
                }
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("APP_INFO_ERR", e.message ?: "Could not inspect installed APK.", e)
            }
        }
    }

    @ReactMethod
    fun verifyManifestSignature(
        canonicalPayloadJson: String,
        signatureBase64: String,
        publicKeyBase64: String,
        promise: Promise
    ) {
        worker.execute {
            try {
                val valid = SseManifestVerifier.verifyEd25519(
                    canonicalPayloadJson,
                    signatureBase64,
                    publicKeyBase64
                )
                promise.resolve(valid)
            } catch (e: Exception) {
                promise.resolve(false)
            }
        }
    }

    @ReactMethod
    fun applyDifferentialPatch(
        rawPatchPath: String,
        rawOutputApkPath: String,
        expectedBaseSha256: String?,
        expectedPatchSha256: String?,
        expectedTargetSha256: String?,
        promise: Promise
    ) {
        worker.execute {
            try {
                val patchFile = File(rawPatchPath.removePrefix("file://"))
                val outputApk = File(rawOutputApkPath.removePrefix("file://"))
                val baseApk = File(reactCtx.applicationInfo.sourceDir)

                val result = SseDiffPatcher.applyPatch(
                    baseApk = baseApk,
                    patchFile = patchFile,
                    outputApk = outputApk,
                    expectedBaseSha256 = expectedBaseSha256,
                    expectedPatchSha256 = expectedPatchSha256,
                    expectedTargetSha256 = expectedTargetSha256
                ) { phase, progress ->
                    emitProgress(phase, progress)
                }

                // Verify reconstructed APK identity, version, and signing certificate
                val check = inspectApkFile(outputApk, expectedTargetSha256)
                if (!check.valid) {
                    outputApk.delete()
                    promise.reject("APK_VERIFY_FAILED", check.reason ?: "Reconstructed APK failed verification.")
                    return@execute
                }

                emitProgress("verified", 1.0)
                val map = Arguments.createMap().apply {
                    putBoolean("ok", true)
                    putString("outputPath", "file://${result.outputPath}")
                    putString("targetSha256", result.targetSha256)
                    putDouble("sizeBytes", result.sizeBytes.toDouble())
                    putString("signingCertSha256", check.signingCertSha256)
                    putString("versionName", check.versionName)
                    putDouble("versionCode", check.versionCode.toDouble())
                }
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("PATCH_APPLY_ERR", e.message ?: "Differential patch reconstruction failed.", e)
            }
        }
    }

    private data class ApkInspection(
        val valid: Boolean,
        val packageName: String,
        val versionName: String,
        val versionCode: Long,
        val sha256: String,
        val signingCertSha256: String,
        val certMatchesInstalled: Boolean,
        val isNewerThanInstalled: Boolean,
        val reason: String?
    )

    private fun inspectApkFile(apkFile: File, expectedSha256: String?): ApkInspection {
        if (!apkFile.exists() || apkFile.length() <= 0L) {
            return ApkInspection(false, "", "", 0L, "", "", false, false, "APK file is missing or empty.")
        }
        val actualSha = SseManifestVerifier.sha256File(apkFile)
        if (!expectedSha256.isNullOrBlank() &&
            !actualSha.equals(expectedSha256.trim(), ignoreCase = true)
        ) {
            return ApkInspection(
                false, "", "", 0L, actualSha, "", false, false,
                "APK SHA-256 verification failed."
            )
        }

        val installedInfo = SseManifestVerifier.getInstalledPackageInfo(reactCtx)
        val installedCert = SseManifestVerifier.extractSigningCertSha256(installedInfo) ?: ""
        val installedVersionCode = SseManifestVerifier.getVersionCode(installedInfo)

        val archiveInfo = SseManifestVerifier.getArchivePackageInfo(reactCtx, apkFile.absolutePath)
            ?: return ApkInspection(
                false, "", "", 0L, actualSha, "", false, false,
                "Android PackageManager could not parse the APK archive."
            )

        val pkgName = archiveInfo.packageName ?: ""
        val verName = archiveInfo.versionName ?: ""
        val verCode = SseManifestVerifier.getVersionCode(archiveInfo)
        val archiveCert = SseManifestVerifier.extractSigningCertSha256(archiveInfo) ?: ""

        if (pkgName != reactCtx.packageName) {
            return ApkInspection(
                false, pkgName, verName, verCode, actualSha, archiveCert, false, verCode > installedVersionCode,
                "Package ID mismatch ($pkgName != ${reactCtx.packageName})."
            )
        }
        val certMatches = installedCert.isNotEmpty() && archiveCert.equals(installedCert, ignoreCase = true)
        if (!certMatches) {
            return ApkInspection(
                false, pkgName, verName, verCode, actualSha, archiveCert, false, verCode > installedVersionCode,
                "APK signing certificate does not match the installed SSE Vault signature."
            )
        }
        val isNewer = verCode >= installedVersionCode
        if (!isNewer) {
            return ApkInspection(
                false, pkgName, verName, verCode, actualSha, archiveCert, true, false,
                "Target APK versionCode ($verCode) is older than installed ($installedVersionCode); Android blocks downgrades."
            )
        }
        return ApkInspection(true, pkgName, verName, verCode, actualSha, archiveCert, true, true, null)
    }

    @ReactMethod
    fun verifyApkFile(rawPath: String, expectedSha256: String?, promise: Promise) {
        worker.execute {
            try {
                val apkFile = File(rawPath.removePrefix("file://"))
                val res = inspectApkFile(apkFile, expectedSha256)
                val map = Arguments.createMap().apply {
                    putBoolean("valid", res.valid)
                    putString("packageName", res.packageName)
                    putString("versionName", res.versionName)
                    putDouble("versionCode", res.versionCode.toDouble())
                    putString("sha256", res.sha256)
                    putString("signingCertSha256", res.signingCertSha256)
                    putBoolean("certMatchesInstalled", res.certMatchesInstalled)
                    putBoolean("isNewerThanInstalled", res.isNewerThanInstalled)
                    if (res.reason != null) putString("reason", res.reason) else putNull("reason")
                }
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("APK_VERIFY_ERR", e.message ?: "Could not verify APK file.", e)
            }
        }
    }

    @ReactMethod
    fun canInstallPackages(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                promise.resolve(true)
                return
            }
            promise.resolve(reactCtx.packageManager.canRequestPackageInstalls())
        } catch (_: Exception) {
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun openInstallPermissionSettings(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                promise.resolve(true)
                return
            }
            val intent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${reactCtx.packageName}")
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val activity = currentActivity
            if (activity != null) {
                activity.startActivity(intent)
            } else {
                reactCtx.startActivity(intent)
            }
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("INSTALL_PERM_ERR", e)
        }
    }

    @ReactMethod
    fun installApk(rawPath: String, promise: Promise) {
        try {
            val cleanPath = rawPath.removePrefix("file://")
            val apkFile = File(cleanPath)
            if (!apkFile.exists() || apkFile.length() <= 0L) {
                promise.reject("APK_NOT_FOUND", "Downloaded APK file is missing or empty.")
                return
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !reactCtx.packageManager.canRequestPackageInstalls()
            ) {
                promise.reject("PERMISSION_REQUIRED", "Enable 'Allow from this source' for SSE Vault to install updates.")
                return
            }

            val authority = "${reactCtx.packageName}.sseupdater.provider"
            val contentUri = FileProvider.getUriForFile(reactCtx, authority, apkFile)

            val installIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }

            val activity = currentActivity
            if (activity != null) {
                activity.startActivity(installIntent)
            } else {
                reactCtx.startActivity(installIntent)
            }
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("APK_INSTALL_ERR", e.message ?: "Could not launch Android APK installer.", e)
        }
    }
}
