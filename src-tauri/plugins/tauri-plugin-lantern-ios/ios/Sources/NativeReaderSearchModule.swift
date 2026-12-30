// Native iOS & iPadOS in-book search sheet (`UISheetPresentationController` +
// `UISearchBar` + `UISegmentedControl` + `UIToolbar` keyboard accessory +
// `UITableView` with `UIListContentConfiguration` + `UIContentUnavailableView`).

import Tauri
import UIKit

private struct ReaderSearchHitArgs: Decodable, Equatable {
  let cfi: String
  let chapter: String?
  let pre: String?
  let matchText: String?
  let post: String?
}

private struct SyncReaderSearchSheetArgs: Decodable {
  let operation: String?
  let generation: Int?
  let sequence: Int?
  let baseSequence: Int?
  let open: Bool
  let focusToken: Int?
  let title: String?
  let placeholder: String?
  let closeLabel: String?
  let query: String?
  let scope: String?
  let scopeBookLabel: String?
  let scopeHighlightsLabel: String?
  let scopeVocabLabel: String?
  let statusText: String?
  let emptyText: String?
  let noResultsText: String?
  let activeCfi: String?
  let isSearching: Bool?
  let progress: Double?
  let hits: [ReaderSearchHitArgs]?
}

private struct ReaderSearchActionEvent: Encodable {
  let kind: String
  let value: String?
}

private let kSearchScopes = ["book", "highlights", "vocab"]

// MARK: - Native Search Sheet View Controller

private final class NativeReaderSearchSheetVC:
  ReaderSheetViewController,
  UISearchBarDelegate,
  UITableViewDataSource,
  UITableViewDelegate
{
  private var backdropView: UIVisualEffectView?
  private let titleLabel = UILabel()
  private let statusLabel = UILabel()
  private var closeButton: UIButton?
  private let searchBar = UISearchBar()
  private let scopeControl = UISegmentedControl(items: ["Whole book", "My highlights", "Vocabulary"])
  private let progressView = UIProgressView(progressViewStyle: .bar)
  private let tableView = UITableView(frame: .zero, style: .plain)

  // Native keyboard accessory toolbar hosting ↑ ↓ (n / m) ✓ navigation controls.
  private let accessoryToolbar = UIToolbar()
  private var prevBarItem: UIBarButtonItem?
  private var nextBarItem: UIBarButtonItem?
  private var counterBarItem: UIBarButtonItem?
  private var doneBarItem: UIBarButtonItem?
  private let counterLabel = UILabel()

  private var hits: [ReaderSearchHitArgs] = []
  private var searchGeneration = -1
  private var searchSequence = 0
  private var activeCfi = ""
  private var lastEmittedQuery = ""
  private var lastFocusToken = -1
  private var pendingAutoFocus = false
  private var lastUserEditAt: TimeInterval = 0

  private var lastHasQuery = false
  private var lastIsSearching = false
  private var lastEmptyText = ""
  private var lastNoResultsText = ""

  private var accentColor: UIColor = .systemIndigo
  private var primaryTextColor: UIColor = .label
  private var surfaceColor: UIColor = .systemBackground

  var onQueryChange: ((String) -> Void)?
  var onScopeChange: ((String) -> Void)?
  var onSelectHit: ((String) -> Void)?
  var onPreviewHit: ((String) -> Void)?
  var onCloseTapped: (() -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityIdentifier = "lantern.reader.searchSheet"

    titleLabel.font = .systemFont(ofSize: 20, weight: .semibold)
    statusLabel.font = .systemFont(ofSize: 13, weight: .medium)
    statusLabel.textColor = .secondaryLabel
    statusLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let closeBtn = makeSheetCloseButton(
      accessibilityId: "lantern.reader.search.close",
      accessibilityLabel: "Close",
      tint: primaryTextColor,
      accent: accentColor
    ) { [weak self] in
      self?.onCloseTapped?()
    }
    closeButton = closeBtn

    let headerRow = UIStackView(arrangedSubviews: [titleLabel, statusLabel, UIView(), closeBtn])
    headerRow.alignment = .center
    headerRow.spacing = 8

    searchBar.searchBarStyle = .minimal
    searchBar.delegate = self
    searchBar.accessibilityIdentifier = "lantern.reader.search.input"

    let textField = searchBar.searchTextField
    textField.autocorrectionType = .no
    textField.autocapitalizationType = .none
    textField.spellCheckingType = .no
    textField.returnKeyType = .search
    textField.clearButtonMode = .whileEditing
    configureAccessoryToolbar()
    textField.inputAccessoryView = accessoryToolbar

    scopeControl.selectedSegmentIndex = 0
    scopeControl.accessibilityIdentifier = "lantern.reader.search.scope"
    scopeControl.addTarget(self, action: #selector(handleScopeChanged), for: .valueChanged)

    progressView.trackTintColor = .tertiarySystemFill
    progressView.isHidden = true

    let topStack = UIStackView(arrangedSubviews: [headerRow, searchBar, scopeControl, progressView])
    topStack.translatesAutoresizingMaskIntoConstraints = false
    topStack.axis = .vertical
    topStack.spacing = 6
    topStack.isLayoutMarginsRelativeArrangement = true
    topStack.directionalLayoutMargins = NSDirectionalEdgeInsets(
      top: 12,
      leading: 16,
      bottom: 0,
      trailing: 16
    )
    view.addSubview(topStack)

    tableView.translatesAutoresizingMaskIntoConstraints = false
    tableView.backgroundColor = .clear
    tableView.separatorInset = UIEdgeInsets(top: 0, left: 20, bottom: 0, right: 20)
    tableView.keyboardDismissMode = .onDrag
    tableView.tableFooterView = UIView()
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "HitCell")
    tableView.dataSource = self
    tableView.delegate = self
    tableView.accessibilityIdentifier = "lantern.reader.search.table"
    view.addSubview(tableView)

    NSLayoutConstraint.activate([
      topStack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      topStack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      topStack.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
      tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      tableView.topAnchor.constraint(equalTo: topStack.bottomAnchor, constant: 6),
      tableView.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
    ])

    applyTheme(
      scheme: themeScheme,
      accent: accentColor,
      surface: surfaceColor,
      primary: primaryTextColor
    )
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    if pendingAutoFocus {
      pendingAutoFocus = false
      searchBar.searchTextField.becomeFirstResponder()
    }
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    searchBar.searchTextField.resignFirstResponder()
  }

  private func configureAccessoryToolbar() {
    accessoryToolbar.sizeToFit()

    let prev = UIBarButtonItem(
      image: UIImage(systemName: "chevron.up"),
      style: .plain,
      target: self,
      action: #selector(handlePrevHit)
    )
    let next = UIBarButtonItem(
      image: UIImage(systemName: "chevron.down"),
      style: .plain,
      target: self,
      action: #selector(handleNextHit)
    )
    let done = UIBarButtonItem(
      image: UIImage(systemName: "checkmark"),
      style: .done,
      target: self,
      action: #selector(handleDoneKeyboard)
    )
    prev.accessibilityIdentifier = "lantern.reader.search.prev"
    next.accessibilityIdentifier = "lantern.reader.search.next"
    done.accessibilityIdentifier = "lantern.reader.search.done"

    counterLabel.font = .monospacedDigitSystemFont(ofSize: 13, weight: .medium)
    counterLabel.textColor = .secondaryLabel
    counterLabel.textAlignment = .center
    counterLabel.translatesAutoresizingMaskIntoConstraints = false
    counterLabel.widthAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true

    let counter = UIBarButtonItem(customView: counterLabel)

    prevBarItem = prev
    nextBarItem = next
    counterBarItem = counter
    doneBarItem = done
    updateAccessoryState()
  }

  func prepareAutoFocus() {
    pendingAutoFocus = true
    lastUserEditAt = 0
  }

  func applyTheme(scheme: String, accent: UIColor, surface: UIColor, primary: UIColor) {
    themeScheme = scheme
    accentColor = accent
    surfaceColor = surface
    primaryTextColor = primary
    guard isViewLoaded else { return }

    let uiStyle: UIUserInterfaceStyle = (scheme == "dark") ? .dark : .light
    applySheetBackdrop(in: self, backdropView: &backdropView, scheme: scheme, surfaceColor: surface)
    applySheetContainerStyle()

    titleLabel.textColor = primary
    progressView.progressTintColor = accent
    searchBar.tintColor = accent
    searchBar.searchTextField.keyboardAppearance = (scheme == "dark") ? .dark : .default
    scopeControl.tintColor = accent

    if var cfg = closeButton?.configuration {
      cfg.baseForegroundColor = primary
      closeButton?.configuration = cfg
    }

    // inputAccessoryView renders in the keyboard window, so style it explicitly.
    accessoryToolbar.overrideUserInterfaceStyle = uiStyle
    prevBarItem?.tintColor = primary
    nextBarItem?.tintColor = primary
    doneBarItem?.tintColor = accent

    tableView.reloadData()
    updateEmptyState(
      hasQuery: lastHasQuery,
      isSearching: lastIsSearching,
      emptyText: lastEmptyText,
      noResultsText: lastNoResultsText
    )
  }

  func apply(_ args: SyncReaderSearchSheetArgs) {
    loadViewIfNeeded()

    if args.operation == "append" {
      guard let generation = args.generation, generation >= searchGeneration else { return }
      guard generation == searchGeneration, args.baseSequence == searchSequence,
        let sequence = args.sequence, sequence > searchSequence else {
        searchGeneration = -1
        searchSequence = 0
        hits.removeAll(keepingCapacity: true)
        tableView.reloadData()
        updateEmptyState(
          hasQuery: lastHasQuery,
          isSearching: lastIsSearching,
          emptyText: lastEmptyText,
          noResultsText: lastNoResultsText
        )
        updateAccessoryState()
        return
      }
      searchSequence = sequence
      hits.append(contentsOf: args.hits ?? [])
      tableView.reloadData()
      updateEmptyState(
        hasQuery: lastHasQuery,
        isSearching: lastIsSearching,
        emptyText: lastEmptyText,
        noResultsText: lastNoResultsText
      )
      updateAccessoryState()
      return
    }

    titleLabel.text = args.title ?? "Search"
    statusLabel.text = args.statusText ?? ""
    statusLabel.isHidden = (args.statusText ?? "").isEmpty

    if let label = args.closeLabel, !label.isEmpty {
      closeButton?.accessibilityLabel = label
    }
    if let placeholder = args.placeholder {
      searchBar.placeholder = placeholder
    }
    if let label = args.scopeBookLabel {
      scopeControl.setTitle(label, forSegmentAt: 0)
    }
    if let label = args.scopeHighlightsLabel {
      scopeControl.setTitle(label, forSegmentAt: 1)
    }
    if let label = args.scopeVocabLabel {
      scopeControl.setTitle(label, forSegmentAt: 2)
    }
    if let scope = args.scope,
      let index = kSearchScopes.firstIndex(of: scope),
      scopeControl.selectedSegmentIndex != index
    {
      scopeControl.selectedSegmentIndex = index
    }

    // Avoid clobbering active IME composition or echoing stale React state back
    // over keystrokes during the 400 ms search debounce window.
    let incoming = args.query ?? ""
    let debounceSettled = (Date().timeIntervalSinceReferenceDate - lastUserEditAt) >= 0.5
    if searchBar.searchTextField.markedTextRange == nil
      && debounceSettled
      && incoming != lastEmittedQuery
      && searchBar.text != incoming
    {
      searchBar.text = incoming
      lastEmittedQuery = incoming
    }

    let token = args.focusToken ?? 0
    if token != lastFocusToken {
      lastFocusToken = token
      if view.window != nil {
        searchBar.searchTextField.becomeFirstResponder()
      } else {
        pendingAutoFocus = true
      }
    }

    let searching = args.isSearching ?? false
    progressView.isHidden = !searching
    progressView.setProgress(Float(max(0, min(1, args.progress ?? 0))), animated: true)

    let operation = args.operation ?? "reset"
    if operation == "reset" {
      if let generation = args.generation, generation < searchGeneration { return }
      searchGeneration = args.generation ?? searchGeneration + 1
      searchSequence = args.sequence ?? 0
    } else if args.generation != searchGeneration {
      return
    }

    let nextHits: [ReaderSearchHitArgs]
    if operation == "control" {
      nextHits = hits
    } else {
      nextHits = args.hits ?? []
    }
    let nextActive = args.activeCfi ?? ""
    if nextHits != hits || nextActive != activeCfi {
      hits = nextHits
      activeCfi = nextActive
      tableView.reloadData()
    }

    let hasQuery = !incoming.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    lastHasQuery = hasQuery
    lastIsSearching = searching
    lastEmptyText = args.emptyText ?? ""
    lastNoResultsText = args.noResultsText ?? ""
    updateEmptyState(
      hasQuery: lastHasQuery,
      isSearching: lastIsSearching,
      emptyText: lastEmptyText,
      noResultsText: lastNoResultsText
    )
    updateAccessoryState()
  }

  private func updateEmptyState(
    hasQuery: Bool,
    isSearching: Bool,
    emptyText: String,
    noResultsText: String
  ) {
    guard !hasQuery || (!isSearching && hits.isEmpty) else {
      tableView.backgroundView = nil
      tableView.separatorStyle = .singleLine
      return
    }

    tableView.separatorStyle = .none
    if #available(iOS 17.0, *) {
      var cfg = hasQuery
        ? UIContentUnavailableConfiguration.search()
        : UIContentUnavailableConfiguration.empty()
      if hasQuery {
        cfg.text = noResultsText
        cfg.textProperties.font = .systemFont(ofSize: 16, weight: .semibold)
        cfg.textProperties.color = primaryTextColor
        cfg.secondaryText = nil
      } else {
        cfg.image = UIImage(systemName: "magnifyingglass")
        cfg.secondaryText = emptyText
      }
      if let existing = tableView.backgroundView as? UIContentUnavailableView {
        existing.configuration = cfg
      } else {
        let unavailableView = UIContentUnavailableView(configuration: cfg)
        unavailableView.accessibilityIdentifier = "lantern.reader.search.empty"
        tableView.backgroundView = unavailableView
      }
    } else {
      let label = UILabel()
      label.text = hasQuery ? noResultsText : emptyText
      label.textColor = .secondaryLabel
      label.textAlignment = .center
      label.numberOfLines = 0
      label.accessibilityIdentifier = "lantern.reader.search.empty"
      tableView.backgroundView = label
    }
  }

  private func updateAccessoryState() {
    guard let prev = prevBarItem, let next = nextBarItem, let done = doneBarItem else { return }
    prev.isEnabled = !hits.isEmpty
    next.isEnabled = !hits.isEmpty

    let flex = UIBarButtonItem(barButtonSystemItem: .flexibleSpace, target: nil, action: nil)
    if !hits.isEmpty,
      let index = hits.firstIndex(where: { $0.cfi == activeCfi }),
      let counter = counterBarItem
    {
      counterLabel.text = "\(index + 1) / \(hits.count)"
      counterLabel.sizeToFit()
      let spacer = UIBarButtonItem(barButtonSystemItem: .fixedSpace, target: nil, action: nil)
      accessoryToolbar.items = [prev, next, spacer, counter, flex, done]
    } else {
      counterLabel.text = ""
      accessoryToolbar.items = [prev, next, flex, done]
    }
  }

  private func stepResult(delta: Int) {
    guard !hits.isEmpty else { return }
    let currentIndex = hits.firstIndex(where: { $0.cfi == activeCfi })
    let nextIndex = currentIndex.map { ($0 + delta + hits.count) % hits.count }
      ?? (delta >= 0 ? 0 : hits.count - 1)
    activeCfi = hits[nextIndex].cfi
    tableView.reloadData()
    tableView.scrollToRow(at: IndexPath(row: nextIndex, section: 0), at: .middle, animated: true)
    updateAccessoryState()
    onPreviewHit?(activeCfi)
  }

  @objc private func handleScopeChanged() {
    let index = scopeControl.selectedSegmentIndex
    if index >= 0, index < kSearchScopes.count {
      onScopeChange?(kSearchScopes[index])
    }
  }

  @objc private func handlePrevHit() {
    stepResult(delta: -1)
  }

  @objc private func handleNextHit() {
    stepResult(delta: 1)
  }

  @objc private func handleDoneKeyboard() {
    searchBar.searchTextField.resignFirstResponder()
  }

  // MARK: - UISearchBarDelegate

  func searchBar(_ searchBar: UISearchBar, textDidChange searchText: String) {
    lastUserEditAt = Date().timeIntervalSinceReferenceDate
    lastEmittedQuery = searchText
    onQueryChange?(searchText)
  }

  func searchBarSearchButtonClicked(_ searchBar: UISearchBar) {
    searchBar.searchTextField.resignFirstResponder()
  }

  // MARK: - UITableViewDataSource & UITableViewDelegate

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    hits.count
  }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let cell = tableView.dequeueReusableCell(withIdentifier: "HitCell", for: indexPath)
    let hit = hits[indexPath.row]
    let isActive = !activeCfi.isEmpty && hit.cfi == activeCfi

    let baseAttrs: [NSAttributedString.Key: Any] = [
      .font: UIFont.systemFont(ofSize: 15),
      .foregroundColor: primaryTextColor.withAlphaComponent(0.88),
    ]
    let matchAttrs: [NSAttributedString.Key: Any] = [
      .font: UIFont.systemFont(ofSize: 15, weight: .semibold),
      .foregroundColor: accentColor,
    ]

    let attributed = NSMutableAttributedString(string: hit.pre ?? "", attributes: baseAttrs)
    if let matchText = hit.matchText, !matchText.isEmpty {
      attributed.append(NSAttributedString(string: matchText, attributes: matchAttrs))
    }
    attributed.append(NSAttributedString(string: hit.post ?? "", attributes: baseAttrs))

    var cfg = cell.defaultContentConfiguration()
    cfg.attributedText = attributed
    cfg.textProperties.numberOfLines = 3

    let chapter = (hit.chapter ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    cfg.secondaryText = chapter.isEmpty ? nil : chapter
    cfg.secondaryTextProperties.font = .systemFont(ofSize: 12, weight: .medium)
    cfg.secondaryTextProperties.color = .secondaryLabel
    cfg.textToSecondaryTextVerticalPadding = 4
    cfg.directionalLayoutMargins = NSDirectionalEdgeInsets(
      top: 10,
      leading: 20,
      bottom: 10,
      trailing: 20
    )
    cell.contentConfiguration = cfg

    var bg = UIBackgroundConfiguration.listPlainCell()
    bg.backgroundColor = isActive ? accentColor.withAlphaComponent(0.14) : .clear
    bg.cornerRadius = 12
    bg.backgroundInsets = NSDirectionalEdgeInsets(top: 2, leading: 12, bottom: 2, trailing: 12)
    cell.backgroundConfiguration = bg
    cell.selectionStyle = .none
    cell.accessibilityIdentifier = "lantern.reader.search.row.\(indexPath.row)"
    return cell
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    guard indexPath.row < hits.count else { return }
    activeCfi = hits[indexPath.row].cfi
    searchBar.searchTextField.resignFirstResponder()
    onSelectHit?(activeCfi)
  }
}

// MARK: - Native Reader Search Module

@objc(NativeReaderSearchModule)
public final class NativeReaderSearchModule:
  NSObject,
  ChromeOverlayModule,
  UISheetPresentationControllerDelegate
{
  public var moduleName: String { "NativeReaderSearchModule" }

  private weak var coordinator: NativeChromeCoordinator?
  private var searchVC: NativeReaderSearchSheetVC?

  public required override init() {
    super.init()
  }

  public func attach(to coordinator: NativeChromeCoordinator) {
    runOnMainActor {
      self.coordinator = coordinator
      coordinator.readerSearchSheetVisibleProvider = { [weak self] in
        self?.searchVC?.presentingViewController != nil
      }
    }
  }

  @objc public func chromeModeDidChange(_ mode: String, animated: Bool) {
    runOnMainActor {
      if mode != "reader" {
        self.dismissSearchSheet(animated: false)
      }
    }
  }

  @objc public func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    runOnMainActor {
      self.refreshAppearance()
    }
  }

  @objc public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.refreshAppearance()
    }
  }

  @MainActor
  fileprivate func applySearchSheet(_ args: SyncReaderSearchSheetArgs) {
    guard let coordinator = coordinator else { return }
    if !args.open || !coordinator.isReaderMode {
      dismissSearchSheet(animated: true)
      return
    }
    guard let rootVC = coordinator.rootViewController else { return }

    let vc = searchVC ?? makeSearchViewController()
    vc.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
    vc.apply(args)

    if vc.presentingViewController == nil {
      vc.prepareAutoFocus()
      // Keep dimming enabled (undimmedMedium: false) so taps outside the sheet
      // are consumed by UIKit to dismiss rather than leaking into the WKWebView
      // and accidentally triggering a word-lookup card.
      configureNativeSheetPresentation(for: vc, undimmedMedium: false, delegate: self)
      let animated = !UIAccessibility.isReduceMotionEnabled
      if let presented = rootVC.presentedViewController, presented !== vc {
        presented.dismiss(animated: false) {
          rootVC.present(vc, animated: animated)
        }
      } else if rootVC.presentedViewController == nil {
        rootVC.present(vc, animated: animated)
      }
      coordinator.refreshReaderChromeVisibility(animated: false)
    }
  }

  @MainActor
  private func makeSearchViewController() -> NativeReaderSearchSheetVC {
    let controller = NativeReaderSearchSheetVC()
    controller.onQueryChange = { [weak self] query in
      self?.emitAction(kind: "setQuery", value: query)
    }
    controller.onScopeChange = { [weak self] scope in
      self?.emitAction(kind: "setScope", value: scope)
    }
    controller.onPreviewHit = { [weak self] cfi in
      self?.emitAction(kind: "preview", value: cfi)
    }
    controller.onSelectHit = { [weak self] cfi in
      self?.dismissSearchSheet(animated: true)
      self?.emitAction(kind: "select", value: cfi)
    }
    controller.onCloseTapped = { [weak self] in
      self?.dismissSearchSheet(animated: true)
      self?.emitAction(kind: "dismiss", value: nil)
    }
    searchVC = controller
    return controller
  }

  @MainActor
  private func dismissSearchSheet(animated: Bool) {
    guard let vc = searchVC, vc.presentingViewController != nil else { return }
    vc.dismiss(animated: animated) { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator?.refreshReaderChromeVisibility(animated: false)
      }
    }
  }

  @MainActor
  private func refreshAppearance() {
    guard let coordinator = coordinator else { return }
    searchVC?.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
  }

  public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    runOnMainActor {
      if presentationController.presentedViewController === self.searchVC {
        self.emitAction(kind: "dismiss", value: nil)
      }
      self.coordinator?.refreshReaderChromeVisibility(animated: false)
    }
  }

  @MainActor
  private func emitAction(kind: String, value: String?) {
    try? coordinator?.plugin?.trigger("readerSearchAction", data: ReaderSearchActionEvent(
      kind: kind,
      value: value
    ))
  }

  private func runOnMainActor(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
      MainActor.assumeIsolated(work)
    } else {
      DispatchQueue.main.async {
        MainActor.assumeIsolated(work)
      }
    }
  }
}

extension LanternIOSPlugin {
  @objc public func syncReaderSearchSheet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncReaderSearchSheetArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        let module = self?.coordinator.module(named: "NativeReaderSearchModule")
          as? NativeReaderSearchModule
        module?.applySearchSheet(args)
        invoke.resolve()
      }
    }
  }
}
