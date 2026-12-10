package com.sse.vault.autofill

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Parcelable
import android.service.autofill.FillResponse
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.view.autofill.AutofillId
import android.view.autofill.AutofillManager
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.annotation.RequiresApi
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * Authenticates the user, then lets them confirm which account to fill.
 *
 *  - FAILS CLOSED: if "Require biometrics" is on and the device has no screen lock / biometrics, nothing is
 *    revealed (earlier versions filled without any authentication in that case).
 *  - One exact match: filled right after authentication. Several: an account chooser. None: a searchable picker
 *    where weaker "possible" matches are listed first and clearly marked.
 *  - Screenshots and the recents thumbnail are blocked (FLAG_SECURE) because account names are shown.
 *  - Result type matches the authentication kind: response authentication must return a FillResponse,
 *    dataset authentication a Dataset (returning the wrong one makes Android drop the result).
 */
@RequiresApi(Build.VERSION_CODES.O)
class SseAutofillAuthActivity : FragmentActivity() {

    private var webDomain: String = ""
    private var webScheme: String = ""
    private var clientPkg: String = ""
    private var usernameId: AutofillId? = null
    private var passwordId: AutofillId? = null
    private var forcePicker: Boolean = false
    private var forResponse: Boolean = true

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)

        webDomain = intent.getStringExtra(EXTRA_WEB_DOMAIN) ?: ""
        webScheme = intent.getStringExtra(EXTRA_WEB_SCHEME) ?: ""
        clientPkg = intent.getStringExtra(EXTRA_PACKAGE_NAME) ?: ""
        forcePicker = intent.getBooleanExtra(EXTRA_FORCE_PICKER, false)
        forResponse = intent.getBooleanExtra(EXTRA_FOR_RESPONSE, true)
        usernameId = getParcelableExtraCompat(intent, EXTRA_USERNAME_ID)
        passwordId = getParcelableExtraCompat(intent, EXTRA_PASSWORD_ID)

        if (!SseAutofillStore.isRequireAuth(this)) {
            onAuthenticated()
            return
        }

        val authenticators =
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        val canAuth = BiometricManager.from(this).canAuthenticate(authenticators)
        if (canAuth != BiometricManager.BIOMETRIC_SUCCESS) {
            failClosed()
            return
        }

        val executor = ContextCompat.getMainExecutor(this)
        val prompt = BiometricPrompt(
            this,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    super.onAuthenticationSucceeded(result)
                    onAuthenticated()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    super.onAuthenticationError(errorCode, errString)
                    cancel()
                }
            }
        )

        val subtitle = when {
            webDomain.isNotBlank() -> "Unlock to fill login for $webDomain"
            clientPkg.isNotBlank() -> "Unlock to fill login for $clientPkg"
            else -> "Unlock SSE Vault to autofill"
        }
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle("SSE Vault Autofill")
            .setSubtitle(subtitle)
            .setAllowedAuthenticators(authenticators)
            .build()
        prompt.authenticate(info)
    }

    private fun cancel() {
        setResult(Activity.RESULT_CANCELED)
        finish()
    }

    private fun failClosed() {
        AlertDialog.Builder(this)
            .setTitle("Screen lock required")
            .setMessage(
                "SSE Vault needs a screen lock or biometrics on this device before it can fill passwords. " +
                    "Set one in Android Settings and try again."
            )
            .setPositiveButton("OK") { _, _ -> cancel() }
            .setOnCancelListener { cancel() }
            .show()
    }

    private fun onAuthenticated() {
        val all = SseAutofillStore.loadEntries(this)
        val m = SseAutofillStore.findMatches(this, all, webDomain, webScheme, clientPkg)
        if (m.insecure) {
            AlertDialog.Builder(this)
                .setTitle("Connection not secure")
                .setMessage("This page uses plain http, so SSE Vault will not fill passwords here.")
                .setPositiveButton("OK") { _, _ -> cancel() }
                .setOnCancelListener { cancel() }
                .show()
            return
        }
        if (!forcePicker && m.exact.size == 1) {
            reply(m.exact)
            return
        }
        showPicker(all, m.exact, m.possible)
    }

    /** Returns the chosen account(s) in the type that matches how authentication was requested. */
    private fun reply(entries: List<AutofillEntry>) {
        val datasets = entries.mapNotNull {
            SseAutofillService.buildDatasetForEntry(this, it, usernameId, passwordId)
        }
        if (datasets.isEmpty()) {
            cancel()
            return
        }
        val result: Parcelable = if (forResponse) {
            val rb = FillResponse.Builder()
            for (ds in datasets.take(8)) rb.addDataset(ds)
            SseAutofillService.addSaveInfo(
                rb,
                ParsedAutofillForm(webDomain, webScheme, clientPkg, usernameId, passwordId, null, "", "")
            )
            rb.build()
        } else {
            datasets[0]
        }
        setResult(Activity.RESULT_OK, Intent().putExtra(AutofillManager.EXTRA_AUTHENTICATION_RESULT, result))
        finish()
    }

    /** Picking an account that was only a weak/unknown match for an app offers to remember the link. */
    private fun onPick(entry: AutofillEntry, exactIds: Set<String>) {
        val unlinkedApp = clientPkg.isNotBlank() && webDomain.isBlank() &&
            !SseAutofillStore.isBrowserPackage(this, clientPkg) && !exactIds.contains(entry.id)
        if (!unlinkedApp) {
            reply(listOf(entry))
            return
        }
        AlertDialog.Builder(this)
            .setTitle("Use this account for this app?")
            .setMessage("Always suggest \"${entry.displayTitle()}\" when $clientPkg asks for a login?")
            .setPositiveButton("Always") { _, _ ->
                SseAutofillStore.addLink(this, entry.id, clientPkg)
                reply(listOf(entry))
            }
            .setNegativeButton("Just this once") { _, _ -> reply(listOf(entry)) }
            .show()
    }

    private fun showPicker(all: List<AutofillEntry>, exact: List<AutofillEntry>, possible: List<AutofillEntry>) {
        val dp = { v: Int ->
            TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()
        }
        val exactIds = exact.map { it.id }.toSet()
        val possibleIds = possible.map { it.id }.toSet()
        val rest = all.filter { !exactIds.contains(it.id) && !possibleIds.contains(it.id) }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#09090b"))
            setPadding(dp(16), dp(42), dp(16), dp(16))
        }
        val headerRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, 0, 0, dp(12))
        }
        val titleView = TextView(this).apply {
            text = if (exact.size > 1) "Choose an account" else "SSE Vault Autofill"
            setTextColor(Color.parseColor("#fafafa"))
            textSize = 20f
            setTypeface(null, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val cancelBtn = TextView(this).apply {
            text = "Cancel"
            contentDescription = "Cancel autofill"
            setTextColor(Color.parseColor("#f59e0b"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            minimumHeight = dp(48)
            minimumWidth = dp(64)
            isClickable = true
            isFocusable = true
            setOnClickListener { cancel() }
        }
        headerRow.addView(titleView)
        headerRow.addView(cancelBtn)
        root.addView(headerRow)

        val context = when {
            webDomain.isNotBlank() -> "for $webDomain"
            clientPkg.isNotBlank() -> "for $clientPkg"
            else -> ""
        }
        if (context.isNotEmpty()) {
            root.addView(TextView(this).apply {
                text = "Filling $context"
                setTextColor(Color.parseColor("#a1a1aa"))
                textSize = 12f
                setPadding(0, 0, 0, dp(8))
            })
        }

        val searchBox = EditText(this).apply {
            hint = "Search app, domain, email or username…"
            setHintTextColor(Color.parseColor("#71717a"))
            setTextColor(Color.parseColor("#fafafa"))
            setBackgroundColor(Color.parseColor("#18181d"))
            setPadding(dp(14), dp(12), dp(14), dp(12))
            minimumHeight = dp(48)
            textSize = 14f
            isSingleLine = true
            contentDescription = "Search your saved logins"
        }
        root.addView(searchBox)

        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f).apply { topMargin = dp(12) }
        }
        val listContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        scroll.addView(listContainer)
        root.addView(scroll)

        fun section(label: String) {
            listContainer.addView(TextView(this).apply {
                text = label
                setTextColor(Color.parseColor("#fbbf24"))
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(4), dp(10), dp(4), dp(6))
            })
        }

        fun row(entry: AutofillEntry, badge: String?) {
            val rowView = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setBackgroundColor(Color.parseColor("#111115"))
                setPadding(dp(14), dp(12), dp(14), dp(12))
                minimumHeight = dp(56)
                isClickable = true
                isFocusable = true
                contentDescription = listOfNotNull(badge, entry.displayTitle(), entry.displaySubtitle()).joinToString(", ")
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = dp(8) }
                setOnClickListener { onPick(entry, exactIds) }
            }
            rowView.addView(TextView(this).apply {
                text = entry.displayTitle()
                setTextColor(Color.parseColor("#fafafa"))
                textSize = 15f
                setTypeface(null, Typeface.BOLD)
            })
            rowView.addView(TextView(this).apply {
                text = entry.displaySubtitle()
                setTextColor(Color.parseColor("#a1a1aa"))
                textSize = 12f
            })
            listContainer.addView(rowView)
        }

        fun render(query: String) {
            listContainer.removeAllViews()
            val q = query.trim().lowercase()
            fun hit(e: AutofillEntry) = q.isEmpty() ||
                e.appName.lowercase().contains(q) || e.domainKey.lowercase().contains(q) ||
                e.label.lowercase().contains(q) || e.email.lowercase().contains(q) || e.username.lowercase().contains(q)

            val ex = exact.filter { hit(it) }
            val po = possible.filter { hit(it) }
            val re = rest.filter { hit(it) }
            if (ex.isEmpty() && po.isEmpty() && re.isEmpty()) {
                listContainer.addView(TextView(this).apply {
                    text = if (all.isEmpty()) {
                        "No logins synced to Autofill yet. Open SSE Vault and unlock once to sync."
                    } else {
                        "No matching logins found."
                    }
                    setTextColor(Color.parseColor("#a1a1aa"))
                    textSize = 14f
                    setPadding(dp(8), dp(24), dp(8), dp(24))
                })
                return
            }
            if (ex.isNotEmpty()) {
                if (po.isNotEmpty() || re.isNotEmpty()) section("MATCHES THIS SITE OR APP")
                ex.forEach { row(it, "Matches") }
            }
            if (po.isNotEmpty()) {
                section("POSSIBLE MATCH — CHECK BEFORE USING")
                po.forEach { row(it, "Possible match") }
            }
            if (re.isNotEmpty()) {
                if (ex.isNotEmpty() || po.isNotEmpty()) section("ALL ACCOUNTS")
                re.take(50).forEach { row(it, null) }
            }
        }

        searchBox.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                render(s?.toString() ?: "")
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        render("")
        setContentView(root)
    }

    @Suppress("DEPRECATION")
    private fun getParcelableExtraCompat(intent: Intent, key: String): AutofillId? {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            intent.getParcelableExtra(key, AutofillId::class.java)
        } else {
            intent.getParcelableExtra(key)
        }
    }

    companion object {
        const val EXTRA_WEB_DOMAIN = "sse_web_domain"
        const val EXTRA_WEB_SCHEME = "sse_web_scheme"
        const val EXTRA_PACKAGE_NAME = "sse_package_name"
        const val EXTRA_USERNAME_ID = "sse_username_id"
        const val EXTRA_PASSWORD_ID = "sse_password_id"
        const val EXTRA_FORCE_PICKER = "sse_force_picker"
        /** true: launched via FillResponse.setAuthentication (result must be a FillResponse); false: Dataset authentication. */
        const val EXTRA_FOR_RESPONSE = "sse_for_response"
    }
}
