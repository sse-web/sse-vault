package com.sse.vault.autofill

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

data class AutofillEntry(
    val id: String,
    val domainKey: String,
    val appName: String,
    val label: String,
    val email: String,
    val username: String,
    val password: String,
    val authType: String,
    val oauthProvider: String
) {
    fun primaryLogin(): String {
        if (username.isNotBlank()) return username
        if (email.isNotBlank()) return email
        return label
    }

    fun displayTitle(): String {
        if (label.isNotBlank() && !label.equals(appName, ignoreCase = true)) {
            return "$appName · $label"
        }
        return appName.ifBlank { domainKey.ifBlank { "SSE Vault" } }
    }

    fun displaySubtitle(): String {
        if (authType == "oauth") {
            val prov = oauthProvider.ifBlank { "OAuth" }
            val who = email.ifBlank { username }
            return if (who.isNotBlank()) "$prov · $who" else "Sign in with $prov"
        }
        return primaryLogin().ifBlank { domainKey }
    }
}

object SseAutofillStore {
    private const val KEYSTORE_PROVIDER = "AndroidKeyStore"
    private const val KEY_ALIAS = "sse_vault_autofill_aes_key_v1"
    private const val INDEX_FILE = "sse_autofill_index.enc"
    private const val PENDING_FILE = "sse_autofill_pending_save.enc"
    private const val PREFS_NAME = "sse_autofill_prefs"
    private const val KEY_SYNC_ENABLED = "sync_enabled"
    private const val KEY_REQUIRE_AUTH = "require_auth"
    private const val LINKS_FILE = "sse_autofill_links.enc"

    fun isSyncEnabled(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_SYNC_ENABLED, true)
    }

    fun isRequireAuth(context: Context): Boolean {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        return prefs.getBoolean(KEY_REQUIRE_AUTH, true)
    }

    fun setPrefs(context: Context, syncEnabled: Boolean, requireAuth: Boolean) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs.edit()
            .putBoolean(KEY_SYNC_ENABLED, syncEnabled)
            .putBoolean(KEY_REQUIRE_AUTH, requireAuth)
            .apply()
        if (!syncEnabled) {
            clearEntries(context)
        }
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(KEYSTORE_PROVIDER)
        ks.load(null)
        val existing = ks.getKey(KEY_ALIAS, null)
        if (existing is SecretKey) return existing

        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }

    private fun writeEncrypted(context: Context, fileName: String, plaintext: String) {
        val key = getOrCreateKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(StandardCharsets.UTF_8))
        val envelope = JSONObject().apply {
            put("v", 1)
            put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            put("ct", Base64.encodeToString(ciphertext, Base64.NO_WRAP))
        }
        File(context.filesDir, fileName).writeText(envelope.toString(), StandardCharsets.UTF_8)
    }

    private fun readEncrypted(context: Context, fileName: String): String? {
        val file = File(context.filesDir, fileName)
        if (!file.exists()) return null
        return try {
            val envelope = JSONObject(file.readText(StandardCharsets.UTF_8))
            val iv = Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)
            val ct = Base64.decode(envelope.getString("ct"), Base64.NO_WRAP)
            val key = getOrCreateKey()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
            String(cipher.doFinal(ct), StandardCharsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    fun saveEntriesJson(context: Context, jsonArrayString: String): Int {
        if (!isSyncEnabled(context)) {
            clearEntries(context)
            return 0
        }
        val arr = JSONArray(jsonArrayString)
        writeEncrypted(context, INDEX_FILE, arr.toString())
        val ids = HashSet<String>()
        for (i in 0 until arr.length()) arr.optJSONObject(i)?.optString("id")?.let { ids.add(it) }
        pruneLinks(context, ids)
        return arr.length()
    }

    fun loadEntries(context: Context): List<AutofillEntry> {
        if (!isSyncEnabled(context)) return emptyList()
        val raw = readEncrypted(context, INDEX_FILE) ?: return emptyList()
        return try {
            val arr = JSONArray(raw)
            val out = ArrayList<AutofillEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                out.add(
                    AutofillEntry(
                        id = o.optString("id", ""),
                        domainKey = o.optString("domainKey", "").lowercase().trim(),
                        appName = o.optString("appName", "").trim(),
                        label = o.optString("label", "").trim(),
                        email = o.optString("email", "").trim(),
                        username = o.optString("username", "").trim(),
                        password = o.optString("password", ""),
                        authType = o.optString("authType", "password").trim(),
                        oauthProvider = o.optString("oauthProvider", "").trim()
                    )
                )
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun clearEntries(context: Context) {
        try {
            File(context.filesDir, INDEX_FILE).delete()
            File(context.filesDir, LINKS_FILE).delete()
        } catch (_: Exception) {
        }
    }

    fun addPendingSave(
        context: Context,
        webDomain: String?,
        packageName: String?,
        username: String,
        password: String
    ) {
        if (username.isBlank() && password.isBlank()) return
        val existingRaw = readEncrypted(context, PENDING_FILE)
        val arr = try {
            if (existingRaw != null) JSONArray(existingRaw) else JSONArray()
        } catch (_: Exception) {
            JSONArray()
        }
        val item = JSONObject().apply {
            put("webDomain", webDomain ?: "")
            put("packageName", packageName ?: "")
            put("username", username)
            put("password", password)
            put("savedAt", System.currentTimeMillis())
        }
        // Keep last 10 pending saves
        val trimmed = JSONArray()
        val start = maxOf(0, arr.length() - 9)
        for (i in start until arr.length()) {
            trimmed.put(arr.get(i))
        }
        trimmed.put(item)
        writeEncrypted(context, PENDING_FILE, trimmed.toString())
    }

    fun getPendingSavesJson(context: Context): String {
        return readEncrypted(context, PENDING_FILE) ?: "[]"
    }

    fun clearPendingSaves(context: Context) {
        try {
            File(context.filesDir, PENDING_FILE).delete()
        } catch (_: Exception) {
        }
    }

    // ---- Phase 4: matching (see SseAutofillMatcher; rules come from assets/sse_autofill_rules.json) ----

    @Volatile private var cachedRules: AutofillRules? = null

    fun rules(context: Context): AutofillRules {
        cachedRules?.let { return it }
        val text = context.assets.open("sse_autofill_rules.json").bufferedReader(StandardCharsets.UTF_8).use { it.readText() }
        val parsed = AutofillRules.fromJson(text)
        cachedRules = parsed
        return parsed
    }

    fun isBrowserPackage(context: Context, pkg: String?): Boolean =
        pkg != null && rules(context).browserPackages.contains(pkg.lowercase().trim())

    /** App <-> entry links the user created by choosing an entry for an app. Survive re-syncs (pruned to existing ids). */
    fun loadLinks(context: Context): Map<String, List<String>> {
        val raw = readEncrypted(context, LINKS_FILE) ?: return emptyMap()
        return try {
            val o = JSONObject(raw)
            val out = HashMap<String, List<String>>()
            val keys = o.keys()
            while (keys.hasNext()) {
                val id = keys.next()
                val arr = o.optJSONArray(id) ?: continue
                out[id] = (0 until arr.length()).map { arr.getString(it) }
            }
            out
        } catch (_: Exception) {
            emptyMap()
        }
    }

    fun addLink(context: Context, entryId: String, packageName: String) {
        if (entryId.isBlank() || packageName.isBlank()) return
        if (isBrowserPackage(context, packageName)) return // a browser is not an app for one site
        val links = HashMap(loadLinks(context))
        val list = (links[entryId] ?: emptyList()).toMutableList()
        if (list.none { it.equals(packageName, ignoreCase = true) }) list.add(packageName.lowercase())
        links[entryId] = list
        writeLinks(context, links)
    }

    private fun writeLinks(context: Context, links: Map<String, List<String>>) {
        val o = JSONObject()
        for ((id, pkgs) in links) o.put(id, JSONArray(pkgs))
        writeEncrypted(context, LINKS_FILE, o.toString())
    }

    private fun pruneLinks(context: Context, validIds: Set<String>) {
        val links = loadLinks(context)
        val kept = links.filterKeys { validIds.contains(it) }
        if (kept.size != links.size) writeLinks(context, kept)
    }

    fun toMatchEntries(context: Context, entries: List<AutofillEntry>): List<MatchEntry> {
        val links = loadLinks(context)
        return entries.map { MatchEntry(it.id, it.domainKey, it.appName, links[it.id] ?: emptyList()) }
    }

    data class Matches(val exact: List<AutofillEntry>, val possible: List<AutofillEntry>, val insecure: Boolean)

    fun findMatches(
        context: Context,
        entries: List<AutofillEntry>,
        webDomain: String?,
        webScheme: String?,
        packageName: String?
    ): Matches {
        if (entries.isEmpty()) return Matches(emptyList(), emptyList(), false)
        val r = SseAutofillMatcher.match(
            toMatchEntries(context, entries),
            MatchRequest(webDomain, webScheme, packageName),
            rules(context)
        )
        val byId = entries.associateBy { it.id }
        return Matches(
            r.exact.mapNotNull { byId[it] },
            r.possible.mapNotNull { byId[it] },
            r.insecure
        )
    }
}
