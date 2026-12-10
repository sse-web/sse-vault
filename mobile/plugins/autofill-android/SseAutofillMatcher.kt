package com.sse.vault.autofill

import org.json.JSONObject

/**
 * Credential matching for Android autofill. Pure Kotlin (only org.json), no Android framework classes,
 * so it runs in plain JVM unit tests.
 *
 * This is a port of mobile/src/lib/autofill-match.ts and is verified against the same fixtures
 * (plugins/autofill-shared/match-fixtures.json) by SseAutofillMatcherTest. The security rules are
 * documented in the TypeScript file; in short: registrable-domain EQUALITY only, no plain-http fills,
 * apps match only via an explicit map or a user-created link, and name-based guesses are only
 * "possible" matches that appear inside the authenticated picker.
 */
class AutofillRules(
    val multiPartTlds: Set<String>,
    val platformHostSuffixes: Set<String>,
    val domainAliases: Map<String, String>,
    val browserPackages: Set<String>,
    val packageDomains: Map<String, String>
) {
    companion object {
        fun fromJson(text: String): AutofillRules {
            val o = JSONObject(text)
            fun strings(key: String): Set<String> {
                val a = o.optJSONArray(key) ?: return emptySet()
                val out = HashSet<String>()
                for (i in 0 until a.length()) out.add(a.getString(i).lowercase())
                return out
            }
            fun map(key: String): Map<String, String> {
                val m = o.optJSONObject(key) ?: return emptyMap()
                val out = HashMap<String, String>()
                val it = m.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    out[k.lowercase()] = m.getString(k).lowercase()
                }
                return out
            }
            return AutofillRules(
                strings("multiPartTlds"),
                strings("platformHostSuffixes"),
                map("domainAliases"),
                strings("browserPackages"),
                map("packageDomains")
            )
        }
    }
}

data class MatchEntry(
    val id: String,
    val domainKey: String,
    val appName: String,
    val linkedPackages: List<String> = emptyList()
)

data class MatchRequest(val webDomain: String?, val webScheme: String?, val packageName: String?)

data class MatchResult(val exact: List<String>, val possible: List<String>, val insecure: Boolean)

object SseAutofillMatcher {
    private val GENERIC_PKG_SEGMENTS = setOf(
        "com", "org", "net", "io", "in", "co", "app", "android", "mobile", "client", "official",
        "free", "pro", "lite", "beta", "dev", "www", "ios", "main", "prod"
    )
    private val SCHEME_PREFIX = Regex("^[a-z][a-z0-9+.-]*://")
    private val PORT_SUFFIX = Regex(":\\d+$")
    private val IPV4 = Regex("^\\d{1,3}(\\.\\d{1,3}){3}$")

    fun registrableDomain(input: String?, rules: AutofillRules): String {
        var host = (input ?: "").trim().lowercase()
        if (host.isEmpty()) return ""
        host = host.replace(SCHEME_PREFIX, "")
        host = host.split('/', '?', '#')[0]
        host = host.replace(PORT_SUFFIX, "").removePrefix("www.").removeSuffix(".")
        if (host.isEmpty()) return ""
        if (host == "localhost" || IPV4.matches(host)) return host
        rules.domainAliases[host]?.let { return it }
        val parts = host.split('.').filter { it.isNotEmpty() }
        if (parts.size <= 2) return host
        val lastTwo = parts.takeLast(2).joinToString(".")
        if (rules.platformHostSuffixes.contains(lastTwo)) return parts.takeLast(3).joinToString(".")
        if (rules.multiPartTlds.contains(lastTwo) && parts.size >= 3) {
            val root3 = parts.takeLast(3).joinToString(".")
            return rules.domainAliases[root3] ?: root3
        }
        return rules.domainAliases[lastTwo] ?: lastTwo
    }

    private fun isLocalOrIp(h: String) = h == "localhost" || IPV4.matches(h)

    fun match(entries: List<MatchEntry>, req: MatchRequest, rules: AutofillRules): MatchResult {
        val pkg = (req.packageName ?: "").trim().lowercase()
        val isBrowser = pkg.isNotEmpty() && rules.browserPackages.contains(pkg)
        val target = registrableDomain(req.webDomain, rules)
        fun domainOf(e: MatchEntry) = registrableDomain(e.domainKey, rules)

        if (target.isNotEmpty()) {
            if ((req.webScheme ?: "").lowercase() == "http" && !isLocalOrIp(target)) {
                return MatchResult(emptyList(), emptyList(), true)
            }
            val exact = entries.filter { domainOf(it).isNotEmpty() && domainOf(it) == target }.map { it.id }
            return MatchResult(exact, emptyList(), false)
        }
        if (pkg.isEmpty() || isBrowser) return MatchResult(emptyList(), emptyList(), false)

        val linked = entries.filter { e -> e.linkedPackages.any { it.lowercase() == pkg } }.map { it.id }
        val mappedDomain = rules.packageDomains[pkg]
        val mapped = if (mappedDomain != null) {
            val md = registrableDomain(mappedDomain, rules)
            entries.filter { domainOf(it) == md }.map { it.id }
        } else emptyList()
        val exact = (linked + mapped).distinct()
        if (exact.isNotEmpty()) return MatchResult(exact, emptyList(), false)

        val tokens = pkg.split('.').filter { it.length >= 4 && !GENERIC_PKG_SEGMENTS.contains(it) }
        if (tokens.isEmpty()) return MatchResult(emptyList(), emptyList(), false)
        val possible = entries.filter { e ->
            val base = domainOf(e).substringBefore('.')
            val app = e.appName.lowercase().replace(Regex("[^a-z0-9]"), "")
            tokens.any { t -> (base.length >= 4 && t == base) || (app.length >= 4 && t == app) }
        }.map { it.id }
        return MatchResult(emptyList(), possible, false)
    }
}
