import Foundation
import Security

/// One saved login as synced by the app (modules/sse-autofill-ios). Decoding is lenient so that a field added by a
/// newer app version never makes the extension drop every credential.
struct SseCredential: Decodable {
  let id: String
  let domainKey: String
  let appName: String
  let label: String
  let username: String
  let email: String
  let password: String

  enum CodingKeys: String, CodingKey { case id, domainKey, appName, label, username, email, password }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    domainKey = (try? c.decode(String.self, forKey: .domainKey)) ?? ""
    appName = (try? c.decode(String.self, forKey: .appName)) ?? ""
    label = (try? c.decode(String.self, forKey: .label)) ?? ""
    username = (try? c.decode(String.self, forKey: .username)) ?? ""
    email = (try? c.decode(String.self, forKey: .email)) ?? ""
    password = (try? c.decode(String.self, forKey: .password)) ?? ""
  }

  var primaryLogin: String {
    if !username.isEmpty { return username }
    if !email.isEmpty { return email }
    return label
  }

  var title: String {
    if !label.isEmpty && label.caseInsensitiveCompare(appName) != .orderedSame && !appName.isEmpty { return "\(appName) · \(label)" }
    return appName.isEmpty ? (domainKey.isEmpty ? "SSE Vault" : domainKey) : appName
  }
}

enum SseSharedStore {
  static let service = "sse.vault.autofill"
  static let metaService = "sse.vault.autofill.meta"

  /// The extension refuses to reveal credentials that were not refreshed by the app within this time.
  /// This bounds how long a device that was signed out remotely (and never reopened the app) keeps working.
  static let maxAgeSeconds: TimeInterval = 14 * 24 * 60 * 60

  static var accessGroup: String? {
    Bundle.main.object(forInfoDictionaryKey: "SSEKeychainGroup") as? String
  }

  private static func query(service: String) -> [String: Any] {
    var q: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service]
    if let g = accessGroup { q[kSecAttrAccessGroup as String] = g }
    return q
  }

  enum Freshness { case ok, missing, stale }

  static func freshness(now: Date = Date()) -> Freshness {
    var q = query(service: metaService)
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    q[kSecReturnData as String] = true
    var out: AnyObject?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess,
          let data = out as? Data,
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let at = obj["syncedAt"] as? Double else { return .missing }
    return now.timeIntervalSince1970 - at > maxAgeSeconds ? .stale : .ok
  }

  /// Only fillable logins (with a password), newest-first order is not guaranteed by Keychain, so callers sort.
  static func loadAll() -> [SseCredential] {
    var q = query(service: service)
    q[kSecMatchLimit as String] = kSecMatchLimitAll
    q[kSecReturnData as String] = true
    var out: AnyObject?
    guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let arr = out as? [Data] else { return [] }
    let dec = JSONDecoder()
    return arr.compactMap { try? dec.decode(SseCredential.self, from: $0) }
      .filter { !$0.password.isEmpty }
      .sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
  }
}
