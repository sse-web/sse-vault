import Foundation

/// Swift port of mobile/src/lib/autofill-match.ts (same algorithm, same data, same fixtures).
/// iOS gives credential providers a website identifier (domain or URL), never an app bundle id, so only the
/// website rules apply here: registrable-domain EQUALITY, and no credentials for plain http pages.
struct AutofillRules: Decodable {
  let multiPartTlds: [String]
  let platformHostSuffixes: [String]
  let domainAliases: [String: String]
  let browserPackages: [String]
  let packageDomains: [String: String]

  static func load(bundle: Bundle = .main) -> AutofillRules? {
    guard let url = bundle.url(forResource: "autofill-rules", withExtension: "json"),
          let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(AutofillRules.self, from: data)
  }
}

struct MatchEntry { let id: String; let domainKey: String; let appName: String; let linkedPackages: [String] }
struct MatchRequest { let webDomain: String?; let webScheme: String?; let packageName: String? }
struct MatchResult: Equatable { var exact: [String]; var possible: [String]; var insecure: Bool }

enum SseMatcher {
  private static let generic: Set<String> = ["com", "org", "net", "io", "in", "co", "app", "android", "mobile", "client", "official", "free", "pro", "lite", "beta", "dev", "www", "ios", "main", "prod"]

  private static func isIPv4(_ s: String) -> Bool { s.range(of: "^\\d{1,3}(\\.\\d{1,3}){3}$", options: .regularExpression) != nil }
  private static func isLocalOrIp(_ s: String) -> Bool { s == "localhost" || isIPv4(s) }

  static func registrableDomain(_ input: String?, _ rules: AutofillRules) -> String {
    var host = (input ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if host.isEmpty { return "" }
    if let r = host.range(of: "^[a-z][a-z0-9+.-]*://", options: .regularExpression) { host.removeSubrange(r) }
    host = String(host.split(omittingEmptySubsequences: false, whereSeparator: { "/?#".contains($0) }).first ?? "")
    if let r = host.range(of: ":\\d+$", options: .regularExpression) { host.removeSubrange(r) }
    if host.hasPrefix("www.") { host.removeFirst(4) }
    if host.hasSuffix(".") { host.removeLast() }
    if host.isEmpty { return "" }
    if isLocalOrIp(host) { return host }
    if let alias = rules.domainAliases[host] { return alias }
    let parts = host.split(separator: ".").map(String.init).filter { !$0.isEmpty }
    if parts.count <= 2 { return host }
    let lastTwo = parts.suffix(2).joined(separator: ".")
    if rules.platformHostSuffixes.contains(lastTwo) { return parts.suffix(3).joined(separator: ".") }
    if rules.multiPartTlds.contains(lastTwo) && parts.count >= 3 {
      let root3 = parts.suffix(3).joined(separator: ".")
      return rules.domainAliases[root3] ?? root3
    }
    return rules.domainAliases[lastTwo] ?? lastTwo
  }

  static func match(_ entries: [MatchEntry], _ req: MatchRequest, _ rules: AutofillRules) -> MatchResult {
    let pkg = (req.packageName ?? "").trimmingCharacters(in: .whitespaces).lowercased()
    let isBrowser = !pkg.isEmpty && rules.browserPackages.contains(pkg)
    let target = registrableDomain(req.webDomain, rules)
    func domainOf(_ e: MatchEntry) -> String { registrableDomain(e.domainKey, rules) }

    if !target.isEmpty {
      if (req.webScheme ?? "").lowercased() == "http" && !isLocalOrIp(target) {
        return MatchResult(exact: [], possible: [], insecure: true)
      }
      return MatchResult(exact: entries.filter { !domainOf($0).isEmpty && domainOf($0) == target }.map { $0.id }, possible: [], insecure: false)
    }
    if pkg.isEmpty || isBrowser { return MatchResult(exact: [], possible: [], insecure: false) }

    let linked = entries.filter { $0.linkedPackages.contains { $0.lowercased() == pkg } }.map { $0.id }
    var mapped: [String] = []
    if let md = rules.packageDomains[pkg] {
      let m = registrableDomain(md, rules)
      mapped = entries.filter { domainOf($0) == m }.map { $0.id }
    }
    var exact: [String] = []
    for id in linked + mapped where !exact.contains(id) { exact.append(id) }
    if !exact.isEmpty { return MatchResult(exact: exact, possible: [], insecure: false) }

    let tokens = pkg.split(separator: ".").map(String.init).filter { $0.count >= 4 && !generic.contains($0) }
    if tokens.isEmpty { return MatchResult(exact: [], possible: [], insecure: false) }
    let possible = entries.filter { e in
      let base = String(domainOf(e).split(separator: ".").first ?? "")
      let app = e.appName.lowercased().filter { $0.isLetter || $0.isNumber }
      return tokens.contains { t in (base.count >= 4 && t == base) || (app.count >= 4 && t == app) }
    }.map { $0.id }
    return MatchResult(exact: [], possible: possible, insecure: false)
  }
}
