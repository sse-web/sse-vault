package com.sse.vault.autofill

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Runs the SAME fixtures as tests/phase4-autofill.test.ts (TypeScript reference) against the Kotlin port.
 * The config plugin copies autofill-rules.json and match-fixtures.json into app/src/test/resources.
 * Run:  cd android && ./gradlew :app:testDebugUnitTest --tests "com.sse.vault.autofill.*"
 */
class SseAutofillMatcherTest {
    private fun resource(name: String): String =
        javaClass.classLoader!!.getResourceAsStream(name)!!.bufferedReader().readText()

    private val rules = AutofillRules.fromJson(resource("autofill-rules.json"))
    private val fixtures = JSONObject(resource("match-fixtures.json"))

    private fun entries(): List<MatchEntry> {
        val a = fixtures.getJSONArray("entries")
        return (0 until a.length()).map { i ->
            val o = a.getJSONObject(i)
            val linked = o.optJSONArray("linkedPackages")
            MatchEntry(
                o.getString("id"), o.getString("domainKey"), o.getString("appName"),
                if (linked == null) emptyList() else (0 until linked.length()).map { linked.getString(it) }
            )
        }
    }

    private fun ids(a: org.json.JSONArray) = (0 until a.length()).map { a.getString(it) }.sorted()

    @Test
    fun allSharedFixturesMatch() {
        val cases = fixtures.getJSONArray("cases")
        assertTrue(cases.length() > 10)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val r = c.getJSONObject("request")
            val result = SseAutofillMatcher.match(
                entries(),
                MatchRequest(
                    if (r.has("webDomain")) r.getString("webDomain") else null,
                    if (r.has("webScheme")) r.getString("webScheme") else null,
                    if (r.has("packageName")) r.getString("packageName") else null
                ),
                rules
            )
            val name = c.getString("name")
            assertEquals("exact: $name", ids(c.getJSONArray("exact")), result.exact.sorted())
            assertEquals("possible: $name", ids(c.getJSONArray("possible")), result.possible.sorted())
            assertEquals("insecure: $name", c.getBoolean("insecure"), result.insecure)
        }
    }

    @Test
    fun registrableDomainHandlesAliasesAndSuffixes() {
        assertEquals("google.com", SseAutofillMatcher.registrableDomain("https://accounts.google.com/x", rules))
        assertEquals("bbc.co.uk", SseAutofillMatcher.registrableDomain("www.bbc.co.uk", rules))
        assertEquals("my-app.vercel.app", SseAutofillMatcher.registrableDomain("a.my-app.vercel.app", rules))
    }
}
