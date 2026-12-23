import AuthenticationServices
import LocalAuthentication
import UIKit

/// SSE Vault's AutoFill Credential Provider.
///
/// Authentication: every fill, from the credential list OR from a QuickType suggestion, requires device owner
/// authentication (Face ID / Touch ID with passcode fallback). If the device has no passcode/biometrics the extension
/// FAILS CLOSED and reveals nothing. `provideCredentialWithoutUserInteraction` always asks iOS to show our UI,
/// so a password can never be supplied silently.
final class CredentialProviderViewController: ASCredentialProviderViewController,
  UITableViewDataSource, UITableViewDelegate, UISearchBarDelegate {

  private let table = UITableView(frame: .zero, style: .insetGrouped)
  private let search = UISearchBar()
  private let message = UILabel()
  private var all: [SseCredential] = []
  private var exactIds: Set<String> = []
  private var visible: [[SseCredential]] = []
  private var titles: [String] = []
  private var rules: AutofillRules?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let bar = UIView()
    let title = UILabel()
    title.text = "SSE Vault"
    title.font = UIFont.preferredFont(forTextStyle: .headline)
    title.adjustsFontForContentSizeCategory = true
    let cancel = UIButton(type: .system)
    cancel.setTitle("Cancel", for: .normal)
    cancel.titleLabel?.font = UIFont.preferredFont(forTextStyle: .body)
    cancel.accessibilityLabel = "Cancel AutoFill"
    cancel.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    [title, cancel].forEach { $0.translatesAutoresizingMaskIntoConstraints = false; bar.addSubview($0) }
    NSLayoutConstraint.activate([
      title.centerXAnchor.constraint(equalTo: bar.centerXAnchor), title.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
      cancel.trailingAnchor.constraint(equalTo: bar.trailingAnchor, constant: -16), cancel.centerYAnchor.constraint(equalTo: bar.centerYAnchor),
      cancel.heightAnchor.constraint(greaterThanOrEqualToConstant: 44), cancel.widthAnchor.constraint(greaterThanOrEqualToConstant: 44)
    ])

    search.placeholder = "Search your saved logins"
    search.delegate = self
    search.autocapitalizationType = .none
    search.accessibilityLabel = "Search your saved logins"
    table.dataSource = self
    table.delegate = self
    table.register(UITableViewCell.self, forCellReuseIdentifier: "c")
    message.numberOfLines = 0
    message.textAlignment = .center
    message.font = UIFont.preferredFont(forTextStyle: .body)
    message.adjustsFontForContentSizeCategory = true
    message.isHidden = true

    let stack = UIStackView(arrangedSubviews: [bar, search, table, message])
    stack.axis = .vertical
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor),
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor), stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      bar.heightAnchor.constraint(equalToConstant: 52)
    ])
    table.isHidden = true
    search.isHidden = true
  }

  // MARK: ASCredentialProviderViewController

  /// The user opened the AutoFill list (keyboard key icon or Passwords option).
  override func prepareCredentialList(for serviceIdentifiers: [ASCredentialServiceIdentifier]) {
    rules = AutofillRules.load()
    authenticate(reason: "Unlock SSE Vault to choose a login") { [weak self] ok in
      guard let self = self else { return }
      guard ok else { return self.finishCancelled(.userCanceled) }
      self.showList(for: serviceIdentifiers)
    }
  }

  /// A QuickType suggestion was tapped. Never supply a password silently: ask iOS to show our UI.
  override func provideCredentialWithoutUserInteraction(for credentialIdentity: ASPasswordCredentialIdentity) {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: ASExtensionError.userInteractionRequired.rawValue))
  }

  override func prepareInterfaceToProvideCredential(for credentialIdentity: ASPasswordCredentialIdentity) {
    authenticate(reason: "Unlock SSE Vault to fill your login") { [weak self] ok in
      guard let self = self else { return }
      guard ok else { return self.finishCancelled(.userCanceled) }
      guard SseSharedStore.freshness() == .ok,
            let cred = SseSharedStore.loadAll().first(where: { $0.id == credentialIdentity.recordIdentifier }) else {
        return self.finishCancelled(.credentialIdentityNotFound)
      }
      self.complete(with: cred)
    }
  }

  // MARK: Authentication (fails closed)

  private func authenticate(reason: String, _ done: @escaping (Bool) -> Void) {
    let ctx = LAContext()
    var err: NSError?
    guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
      showMessage("Set a passcode or Face ID / Touch ID on this device to use SSE Vault AutoFill.")
      return
    }
    ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, _ in
      DispatchQueue.main.async { done(ok) }
    }
  }

  // MARK: List

  private func showList(for ids: [ASCredentialServiceIdentifier]) {
    switch SseSharedStore.freshness() {
    case .missing:
      return showMessage("No logins are available yet. Open SSE Vault and unlock it once.")
    case .stale:
      return showMessage("SSE Vault hasn't refreshed in a while. Open the app and unlock it, then try again.")
    case .ok: break
    }
    all = SseSharedStore.loadAll()
    // iOS passes the website (domain or URL), never an app id.
    var host: String? = nil
    var scheme: String? = nil
    if let first = ids.first {
      if first.type == .URL, let u = URLComponents(string: first.identifier) { host = u.host; scheme = u.scheme } else { host = first.identifier; scheme = "https" }
    }
    if let rules = rules {
      let entries = all.map { MatchEntry(id: $0.id, domainKey: $0.domainKey, appName: $0.appName, linkedPackages: []) }
      let result = SseMatcher.match(entries, MatchRequest(webDomain: host, webScheme: scheme, packageName: nil), rules)
      if result.insecure { return showMessage("This page uses plain http, so SSE Vault will not fill passwords here.") }
      exactIds = Set(result.exact)
    }
    if all.isEmpty { return showMessage("No fillable logins found. Add a login with a password in SSE Vault.") }
    // One exact match: fill straight after authentication (the user already confirmed with Face ID).
    if exactIds.count == 1, let only = all.first(where: { exactIds.contains($0.id) }) { return complete(with: only) }
    table.isHidden = false
    search.isHidden = false
    applyFilter("")
  }

  private func applyFilter(_ q: String) {
    let s = q.trimmingCharacters(in: .whitespaces).lowercased()
    let hit: (SseCredential) -> Bool = { c in
      s.isEmpty || c.appName.lowercased().contains(s) || c.domainKey.lowercased().contains(s) || c.label.lowercased().contains(s) ||
        c.email.lowercased().contains(s) || c.username.lowercased().contains(s)
    }
    let exact = all.filter { exactIds.contains($0.id) && hit($0) }
    let rest = all.filter { !exactIds.contains($0.id) && hit($0) }
    visible = []; titles = []
    if !exact.isEmpty { visible.append(exact); titles.append(rest.isEmpty ? "" : "Matches this website") }
    if !rest.isEmpty { visible.append(rest); titles.append(exact.isEmpty ? "" : "All accounts") }
    table.reloadData()
    if visible.isEmpty { showMessage(all.isEmpty ? "No logins yet." : "No matching logins.", keepList: true) } else { message.isHidden = true }
  }

  func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) { applyFilter(searchText) }
  func searchBarSearchButtonClicked(_ searchBar: UISearchBar) { searchBar.resignFirstResponder() }

  func numberOfSections(in tableView: UITableView) -> Int { visible.count }
  func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { titles[section].isEmpty ? nil : titles[section] }
  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { visible[section].count }
  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "c", for: indexPath)
    let c = visible[indexPath.section][indexPath.row]
    var cfg = cell.defaultContentConfiguration()
    cfg.text = c.title
    cfg.secondaryText = c.primaryLogin
    cfg.textProperties.font = UIFont.preferredFont(forTextStyle: .headline)
    cfg.secondaryTextProperties.font = UIFont.preferredFont(forTextStyle: .subheadline)
    cell.contentConfiguration = cfg
    cell.accessibilityLabel = "\(c.title), \(c.primaryLogin)"
    return cell
  }
  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    tableView.deselectRow(at: indexPath, animated: true)
    complete(with: visible[indexPath.section][indexPath.row])
  }

  // MARK: Completion

  private func complete(with c: SseCredential) {
    extensionContext.completeRequest(withSelectedCredential: ASPasswordCredential(user: c.primaryLogin, password: c.password), completionHandler: nil)
  }

  private func finishCancelled(_ code: ASExtensionError.Code) {
    extensionContext.cancelRequest(withError: NSError(domain: ASExtensionErrorDomain, code: code.rawValue))
  }

  @objc private func cancelTapped() { finishCancelled(.userCanceled) }

  private func showMessage(_ text: String, keepList: Bool = false) {
    message.text = text
    message.isHidden = false
    if !keepList { table.isHidden = true; search.isHidden = true }
    UIAccessibility.post(notification: .announcement, argument: text)
  }
}
