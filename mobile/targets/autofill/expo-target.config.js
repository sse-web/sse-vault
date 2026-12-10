/**
 * AutoFill Credential Provider extension (iOS 15+), built with @bacons/apple-targets.
 * The Swift sources in this folder are compiled into the extension target; autofill-rules.json is a bundled resource.
 *
 * Capabilities the extension needs (Apple Developer portal, on the extension's App ID `<app id>.autofill`):
 *   - AutoFill Credential Provider  (entitlement com.apple.developer.authentication-services.autofill-credential-provider)
 *   - Keychain Sharing group        ($(AppIdentifierPrefix)com.sse.vault.shared), same value as the main app.
 * See docs/PHASE4_MOBILE_EXPERIENCE.md ("Apple signing and provisioning").
 *
 * @type {import('@bacons/apple-targets/app.plugin').ConfigFunction}
 */
module.exports = (config) => ({
  type: "credentials-provider",
  name: "SseAutofill",
  displayName: "SSE Vault",
  bundleIdentifier: ".autofill",
  deploymentTarget: "15.1",
  frameworks: ["AuthenticationServices", "LocalAuthentication", "Security"],
  infoPlist: {
    NSFaceIDUsageDescription: "SSE Vault uses Face ID to confirm it is you before filling a password.",
    SSEKeychainGroup: "$(AppIdentifierPrefix)com.sse.vault.shared",
    NSExtension: {
      NSExtensionPointIdentifier: "com.apple.authentication-services-credential-provider-ui",
      NSExtensionPrincipalClass: "$(PRODUCT_MODULE_NAME).CredentialProviderViewController",
      ASCredentialProviderExtensionCapabilities: { ProvidesPasswords: true },
    },
  },
  entitlements: {
    "com.apple.developer.authentication-services.autofill-credential-provider": true,
    "keychain-access-groups": ["$(AppIdentifierPrefix)com.sse.vault.shared"],
  },
});
