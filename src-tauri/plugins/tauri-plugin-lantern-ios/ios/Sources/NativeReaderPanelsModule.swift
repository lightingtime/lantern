// Native iOS & iPadOS reader panels module (TOC native sheet, Aa typography
// native sheet, and AI panel floating Liquid Glass header with 120 Hz frame sync).
//
// Design contract (maple 2026-12-15):
// - Zero glass while reading (menu & panels hidden): `readerSheetVisible` stays
//   `false` and all panel views stay hidden/dismissed.
// - TOC & Aa open as real UIKit `UISheetPresentationController` sheets (native
//   Liquid Glass on iOS 26+, system material on iOS 18-25, opaque surface under
//   Reduce Transparency) on both iPhone and iPad.
// - Aa uses `largestUndimmedDetentIdentifier = .medium` so readers preview live
//   font/theme/spacing changes against un-dimmed book text while JS's overlay
//   shield blocks word-lookup tap-through on outside taps.
// - AI panel pairs frosted Web sheet/card content (streaming Markdown, citations,
//   composer) with a native Liquid Glass header bar (Lantern flame + chat picker
//   `UIMenu` + `+` New Chat + `…` native `UIMenu` + `×` Close) synchronized at
//   120 Hz via `WKScriptMessageHandler("lanternReaderSheet")`.
// - Leaving `/reader/*` dismisses every presented reader sheet and hides the AI
//   header immediately with zero residue on the shelf.

import QuartzCore
import Tauri
import UIKit
import WebKit

// MARK: - Wire Payloads & Events

private struct ReaderTocItemArgs: Decodable, Equatable {
  let title: String
  let page: Int
  let depth: Int
  let disabled: Bool?
  let hasChildren: Bool?
  let expanded: Bool?
}

private struct SyncReaderTocSheetArgs: Decodable {
  let open: Bool
  let title: String?
  let countLabel: String?
  let bookTitle: String?
  let chapterTitle: String?
  let progressText: String?
  let progressFraction: Double?
  let currentPage: Int?
  let items: [ReaderTocItemArgs]?
  let closeLabel: String?
  let emptyLabel: String?
}

private struct ReaderSelectOptionArgs: Decodable, Equatable {
  let value: String
  let label: String
  let group: String?
  let disabled: Bool?
}

private struct ReaderThemeOptionArgs: Decodable, Equatable {
  let id: String
  let label: String
  let fillHex: String
  let isDark: Bool?
}

private struct SyncReaderTypographySheetArgs: Decodable {
  let open: Bool
  let title: String?
  let closeLabel: String?
  let hasBookId: Bool?
  let onlyThisBook: Bool?
  let onlyThisBookLabel: String?
  let onlyThisBookHint: String?
  let supportsContinuousScroll: Bool?
  let supportsReflowSettings: Bool?
  let supportsWordMarkers: Bool?
  let readingMode: String?
  let readingModeLabel: String?
  let pageTurningLabel: String?
  let scrollingLabel: String?
  let showPageColumns: Bool?
  let pageColumns: Int?
  let pageLayoutLabel: String?
  let singlePageLabel: String?
  let twoPagesLabel: String?
  let singlePageHint: String?
  let flowMenuLabel: String?
  let flowMenuValue: String?
  let flowMenuOptions: [ReaderSelectOptionArgs]?
  let fontSize: Int?
  let fontSizeMin: Int?
  let fontSizeMax: Int?
  let fontSizeStep: Int?
  let theme: String?
  let themes: [ReaderThemeOptionArgs]?
  let fontSectionLabel: String?
  let latinFontLabel: String?
  let latinFont: String?
  let latinFontOptions: [ReaderSelectOptionArgs]?
  let cjkFontLabel: String?
  let cjkFont: String?
  let cjkFontOptions: [ReaderSelectOptionArgs]?
  let layoutSectionLabel: String?
  let lineSpacingLabel: String?
  let lineSpacingAuto: Bool?
  let lineSpacingValue: Double?
  let lineSpacingAutoLabel: String?
  let lineSpacingAutoHint: String?
  let charSpacingLabel: String?
  let charSpacing: Int?
  let wordSpacingLabel: String?
  let wordSpacing: Int?
  let marginsLabel: String?
  let margins: Int?
  let paragraphSectionLabel: String?
  let justifyLabel: String?
  let justifyHint: String?
  let textJustification: Bool?
  let paragraphSpacingLabel: String?
  let paragraphSpacing: String?
  let paragraphSpacingOptions: [ReaderSelectOptionArgs]?
  let firstLineIndentLabel: String?
  let firstLineIndentHint: String?
  let firstLineIndent: Bool?
  let paragraphExclusiveHint: String?
  let wordMarkersSectionLabel: String?
  let lookupMarkersLabel: String?
  let showLookupMarkers: Bool?
  let newVocabMarkersLabel: String?
  let showNewVocabMarkers: Bool?
  let learningMarkersLabel: String?
  let showLearningMarkers: Bool?
  let learningSectionLabel: String?
  let passiveVocabLabel: String?
  let passiveVocabHint: String?
  let passiveVocabEnabled: Bool?
  let passiveVocabAvailable: Bool?
  let passiveVocabSettingsLabel: String?
  let chapterEndHintLabel: String?
  let chapterEndHintDesc: String?
  let chapterEndReviewHint: Bool?
  let overrideCount: Int?
  let overrideSectionLabel: String?
  let overrideManageHint: String?
  let promoteLabel: String?
  let canPromote: Bool?
  let restoreAllLabel: String?
  let canRestore: Bool?
  let scopeBusy: Bool?
  let undoLabel: String?
  let undoButtonLabel: String?
  let canClearLookupMarks: Bool?
  let clearLookupMarksLabel: String?
  let clearLookupMarksConfirm: String?
  let clearLookupMarksActionLabel: String?
  let cancelLabel: String?
}

private struct ReaderAiChatItemArgs: Decodable, Equatable {
  let id: String
  let title: String
  let subtitle: String?
  let active: Bool?
}

private struct SyncReaderAiHeaderArgs: Decodable {
  let open: Bool
  let title: String?
  let titling: Bool?
  let titlingLabel: String?
  let newChatLabel: String?
  let moreLabel: String?
  let closeLabel: String?
  let chats: [ReaderAiChatItemArgs]?
  let noChatsLabel: String?
  let deleteChatLabel: String?
  let canRename: Bool?
  let renameLabel: String?
  let renameConfirmLabel: String?
  let cancelLabel: String?
  let scope: String?
  let scopeLabel: String?
  let scopeOptions: [ReaderSelectOptionArgs]?
  let spoilerGuardLabel: String?
  let spoilerGuardEnabled: Bool?
  let canPrepareOverview: Bool?
  let prepareOverviewLabel: String?
  let prepareOverviewDisabled: Bool?
  let indexManagerLabel: String?
  let canOpenIndex: Bool?
  let showCloseButton: Bool?
}

private struct ReaderTocActionEvent: Encodable {
  let kind: String
  let page: Int?
}

private struct ReaderSettingsActionEvent: Encodable {
  let kind: String
  let key: String?
  let stringValue: String?
  let numberValue: Double?
  let boolValue: Bool?
}

private struct ReaderAiHeaderActionEvent: Encodable {
  let kind: String
  let chatId: String?
  let value: String?
}

// MARK: - Weak WKScriptMessageHandler Proxy

private final class ReaderSheetScriptProxy: NSObject, WKScriptMessageHandler {
  weak var target: NativeReaderPanelsModule?

  init(target: NativeReaderPanelsModule) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    let body = message.body
    if Thread.isMainThread {
      MainActor.assumeIsolated {
        self.target?.handleSheetFrameMessage(body)
      }
    } else {
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          self?.target?.handleSheetFrameMessage(body)
        }
      }
    }
  }
}

// MARK: - Shared Sheet Chrome Helpers

@MainActor
func configureNativeSheetPresentation(
  for vc: UIViewController,
  undimmedMedium: Bool,
  delegate: UISheetPresentationControllerDelegate
) {
  vc.modalPresentationStyle = .pageSheet
  guard let sheet = vc.sheetPresentationController else { return }
  sheet.delegate = delegate
  sheet.detents = [.medium(), .large()]
  sheet.selectedDetentIdentifier = .medium
  sheet.prefersGrabberVisible = true
  sheet.prefersScrollingExpandsWhenScrolledToEdge = true
  sheet.prefersEdgeAttachedInCompactHeight = true
  sheet.widthFollowsPreferredContentSizeWhenEdgeAttached = false
  if undimmedMedium {
    sheet.largestUndimmedDetentIdentifier = .medium
  }
  if GlassSurface.currentTier() != .tierA {
    sheet.preferredCornerRadius = 24.0
  }
}

@MainActor
func makeSheetCloseButton(
  accessibilityId: String,
  accessibilityLabel: String,
  tint: UIColor,
  accent: UIColor,
  onTap: @escaping () -> Void
) -> UIButton {
  var cfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: accent)
  cfg.cornerStyle = .capsule
  cfg.contentInsets = .zero
  cfg.image = UIImage(
    systemName: "xmark",
    withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
  )
  cfg.baseForegroundColor = tint
  let btn = UIButton(configuration: cfg, primaryAction: UIAction { _ in onTap() })
  btn.translatesAutoresizingMaskIntoConstraints = false
  btn.accessibilityIdentifier = accessibilityId
  btn.accessibilityLabel = accessibilityLabel
  NSLayoutConstraint.activate([
    btn.widthAnchor.constraint(equalToConstant: 36),
    btn.heightAnchor.constraint(equalToConstant: 36),
  ])
  return btn
}

/// A reader sheet takes the look of the book's paper, also when the phone's own
/// appearance differs. The container and the presented view belong to UIKit and
/// follow the phone, so they are told each time the sheet comes up.
class ReaderSheetViewController: UIViewController {
  var themeScheme: String = "light"

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    applySheetContainerStyle()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    applySheetContainerStyle()
  }

  func applySheetContainerStyle() {
    let uiStyle: UIUserInterfaceStyle = (themeScheme == "dark") ? .dark : .light
    presentationController?.containerView?.overrideUserInterfaceStyle = uiStyle
    sheetPresentationController?.presentedView?.overrideUserInterfaceStyle = uiStyle
  }
}

@MainActor
func applySheetBackdrop(
  in vc: UIViewController,
  backdropView: inout UIVisualEffectView?,
  scheme: String,
  surfaceColor: UIColor
) {
  vc.overrideUserInterfaceStyle = (scheme == "dark") ? .dark : .light
  let tier = GlassSurface.currentTier()
  if tier == .tierA {
    // On iOS 26+, leaving the sheet root background clear exposes the native
    // Liquid Glass sheet surface rendered by UISheetPresentationController.
    // A light system can still tint that glass bright, so dark paper lays a
    // translucent fill of its own over it.
    vc.view.backgroundColor = (scheme == "dark") ? surfaceColor.withAlphaComponent(0.84) : .clear
    backdropView?.isHidden = true
  } else {
    vc.view.backgroundColor = .clear
    if backdropView == nil {
      let bg = GlassSurface.makeEffectView(
        style: .regular,
        interactive: false,
        surfaceColor: surfaceColor
      )
      bg.translatesAutoresizingMaskIntoConstraints = false
      vc.view.insertSubview(bg, at: 0)
      NSLayoutConstraint.activate([
        bg.leadingAnchor.constraint(equalTo: vc.view.leadingAnchor),
        bg.trailingAnchor.constraint(equalTo: vc.view.trailingAnchor),
        bg.topAnchor.constraint(equalTo: vc.view.topAnchor),
        bg.bottomAnchor.constraint(equalTo: vc.view.bottomAnchor),
      ])
      backdropView = bg
    }
    backdropView?.isHidden = false
    if let bg = backdropView {
      GlassSurface.applyEffect(to: bg, style: .regular, interactive: false, surfaceColor: surfaceColor)
    }
  }
}

// MARK: - Native TOC Sheet View Controller

private final class TocChapterCell: UITableViewCell {
  static let reuseId = "LanternTocChapterCell"

  private let highlightPill = UIView()
  private let timelineLine = UIView()
  private let timelineDot = UIView()
  private let chevronButton = UIButton(type: .system)
  private let titleLabel = UILabel()
  private var leadingIndentConstraint: NSLayoutConstraint?
  private var onToggleExpand: (() -> Void)?

  override init(style: UITableViewCell.CellStyle, reuseIdentifier: String?) {
    super.init(style: style, reuseIdentifier: reuseIdentifier)
    backgroundColor = .clear
    contentView.backgroundColor = .clear
    selectionStyle = .none

    highlightPill.translatesAutoresizingMaskIntoConstraints = false
    highlightPill.layer.cornerRadius = 12
    highlightPill.layer.cornerCurve = .continuous
    contentView.addSubview(highlightPill)

    timelineLine.translatesAutoresizingMaskIntoConstraints = false
    timelineLine.isUserInteractionEnabled = false
    contentView.addSubview(timelineLine)

    timelineDot.translatesAutoresizingMaskIntoConstraints = false
    timelineDot.layer.cornerRadius = 3.5
    timelineDot.isUserInteractionEnabled = false
    contentView.addSubview(timelineDot)

    chevronButton.translatesAutoresizingMaskIntoConstraints = false
    chevronButton.addTarget(self, action: #selector(handleChevronTap), for: .touchUpInside)
    contentView.addSubview(chevronButton)

    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.numberOfLines = 2
    titleLabel.lineBreakMode = .byTruncatingTail
    contentView.addSubview(titleLabel)

    let indent = chevronButton.leadingAnchor.constraint(
      equalTo: contentView.leadingAnchor,
      constant: 30
    )
    leadingIndentConstraint = indent

    NSLayoutConstraint.activate([
      highlightPill.leadingAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 12),
      highlightPill.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -12),
      highlightPill.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 2),
      highlightPill.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -2),

      timelineLine.widthAnchor.constraint(equalToConstant: 1),
      timelineLine.centerXAnchor.constraint(equalTo: contentView.leadingAnchor, constant: 22),
      timelineLine.topAnchor.constraint(equalTo: contentView.topAnchor),
      timelineLine.bottomAnchor.constraint(equalTo: contentView.bottomAnchor),

      timelineDot.widthAnchor.constraint(equalToConstant: 7),
      timelineDot.heightAnchor.constraint(equalToConstant: 7),
      timelineDot.centerXAnchor.constraint(equalTo: timelineLine.centerXAnchor),
      timelineDot.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),

      indent,
      chevronButton.centerYAnchor.constraint(equalTo: contentView.centerYAnchor),
      chevronButton.widthAnchor.constraint(equalToConstant: 28),
      chevronButton.heightAnchor.constraint(equalToConstant: 36),

      titleLabel.leadingAnchor.constraint(equalTo: chevronButton.trailingAnchor, constant: 2),
      titleLabel.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -20),
      titleLabel.topAnchor.constraint(equalTo: contentView.topAnchor, constant: 10),
      titleLabel.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -10),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func configure(
    item: ReaderTocItemArgs,
    currentPage: Int,
    accent: UIColor,
    primaryText: UIColor,
    onToggleExpand: @escaping () -> Void
  ) {
    self.onToggleExpand = onToggleExpand
    let isActive = item.page == currentPage
    let isDisabled = item.disabled ?? false
    let hasChildren = item.hasChildren ?? false
    let isExpanded = item.expanded ?? false
    let clampedDepth = max(0, min(4, item.depth))

    leadingIndentConstraint?.constant = 28.0 + CGFloat(clampedDepth) * 16.0

    highlightPill.backgroundColor = isActive ? accent.withAlphaComponent(0.14) : .clear
    timelineLine.backgroundColor = UIColor.separator.withAlphaComponent(0.45)

    if isActive {
      timelineDot.backgroundColor = .systemBackground
      timelineDot.layer.borderWidth = 2.0
      timelineDot.layer.borderColor = accent.cgColor
    } else if item.page < currentPage {
      timelineDot.backgroundColor = accent.withAlphaComponent(0.85)
      timelineDot.layer.borderWidth = 0
    } else {
      timelineDot.backgroundColor = .clear
      timelineDot.layer.borderWidth = 1.0
      timelineDot.layer.borderColor = UIColor.tertiaryLabel.cgColor
    }

    chevronButton.isHidden = !hasChildren
    if hasChildren {
      let sym = UIImage(
        systemName: "chevron.right",
        withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
      )
      chevronButton.setImage(sym, for: .normal)
      chevronButton.tintColor = .secondaryLabel
      chevronButton.transform = isExpanded ? CGAffineTransform(rotationAngle: .pi / 2) : .identity
    }

    titleLabel.text = item.title
    if isActive {
      titleLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
      titleLabel.textColor = accent
    } else if clampedDepth == 0 {
      titleLabel.font = UIFont.systemFont(ofSize: 15, weight: .medium)
      titleLabel.textColor = isDisabled ? UIColor.secondaryLabel.withAlphaComponent(0.45) : primaryText
    } else {
      titleLabel.font = UIFont.systemFont(ofSize: 14, weight: .regular)
      titleLabel.textColor = isDisabled
        ? UIColor.secondaryLabel.withAlphaComponent(0.45)
        : UIColor.secondaryLabel
    }
    accessibilityIdentifier = "lantern.reader.toc.row.\(item.page)"
  }

  @objc private func handleChevronTap() {
    onToggleExpand?()
  }
}

private final class NativeReaderTocSheetVC: ReaderSheetViewController, UITableViewDataSource, UITableViewDelegate {
  private var backdropView: UIVisualEffectView?
  private let headerView = UIView()
  private let titleLabel = UILabel()
  private let countLabel = UILabel()
  private var closeButton: UIButton?
  private let summaryCard = UIView()
  private let summaryChapterLabel = UILabel()
  private let summaryProgressLabel = UILabel()
  private let summaryProgressBar = UIProgressView(progressViewStyle: .default)
  private let tableView = UITableView(frame: .zero, style: .plain)
  private let emptyLabel = UILabel()

  private var items: [ReaderTocItemArgs] = []
  private var currentPage: Int = 1
  private var accentColor: UIColor = .systemIndigo
  private var primaryTextColor: UIColor = .label
  private var surfaceColor: UIColor = .systemBackground
  private var hasScrolledToActive: Bool = false

  var onNavigate: ((Int) -> Void)?
  var onToggleExpand: ((Int) -> Void)?
  var onCloseTapped: (() -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityIdentifier = "lantern.reader.tocSheet"

    headerView.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(headerView)

    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .semibold)
    headerView.addSubview(titleLabel)

    countLabel.translatesAutoresizingMaskIntoConstraints = false
    countLabel.font = UIFont.systemFont(ofSize: 13, weight: .medium)
    countLabel.textColor = .secondaryLabel
    headerView.addSubview(countLabel)

    let closeBtn = makeSheetCloseButton(
      accessibilityId: "lantern.reader.toc.close",
      accessibilityLabel: "Close",
      tint: primaryTextColor,
      accent: accentColor
    ) { [weak self] in
      self?.onCloseTapped?()
    }
    headerView.addSubview(closeBtn)
    closeButton = closeBtn

    summaryCard.translatesAutoresizingMaskIntoConstraints = false
    summaryCard.layer.cornerRadius = 14
    summaryCard.layer.cornerCurve = .continuous
    summaryCard.backgroundColor = UIColor.secondarySystemFill.withAlphaComponent(0.55)
    view.addSubview(summaryCard)

    summaryChapterLabel.translatesAutoresizingMaskIntoConstraints = false
    summaryChapterLabel.font = UIFont.systemFont(ofSize: 13.5, weight: .semibold)
    summaryChapterLabel.numberOfLines = 1
    summaryChapterLabel.lineBreakMode = .byTruncatingTail

    summaryProgressLabel.translatesAutoresizingMaskIntoConstraints = false
    summaryProgressLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular)
    summaryProgressLabel.textColor = .secondaryLabel
    summaryProgressLabel.numberOfLines = 1

    summaryProgressBar.translatesAutoresizingMaskIntoConstraints = false
    summaryProgressBar.trackTintColor = UIColor.tertiarySystemFill

    let summaryStack = UIStackView(arrangedSubviews: [
      summaryChapterLabel,
      summaryProgressLabel,
      summaryProgressBar,
    ])
    summaryStack.translatesAutoresizingMaskIntoConstraints = false
    summaryStack.axis = .vertical
    summaryStack.spacing = 4
    summaryCard.addSubview(summaryStack)

    tableView.translatesAutoresizingMaskIntoConstraints = false
    tableView.backgroundColor = .clear
    tableView.separatorStyle = .none
    tableView.rowHeight = UITableView.automaticDimension
    tableView.estimatedRowHeight = 44
    tableView.contentInset = UIEdgeInsets(top: 6, left: 0, bottom: 24, right: 0)
    tableView.register(TocChapterCell.self, forCellReuseIdentifier: TocChapterCell.reuseId)
    tableView.dataSource = self
    tableView.delegate = self
    tableView.accessibilityIdentifier = "lantern.reader.toc.table"
    view.addSubview(tableView)

    emptyLabel.translatesAutoresizingMaskIntoConstraints = false
    emptyLabel.font = UIFont.systemFont(ofSize: 15, weight: .regular)
    emptyLabel.textColor = .secondaryLabel
    emptyLabel.textAlignment = .center
    emptyLabel.isHidden = true
    view.addSubview(emptyLabel)

    NSLayoutConstraint.activate([
      headerView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      headerView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      headerView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
      headerView.heightAnchor.constraint(equalToConstant: 44),

      titleLabel.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 20),
      titleLabel.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

      countLabel.leadingAnchor.constraint(equalTo: titleLabel.trailingAnchor, constant: 8),
      countLabel.firstBaselineAnchor.constraint(equalTo: titleLabel.firstBaselineAnchor),

      closeBtn.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -16),
      closeBtn.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),
      countLabel.trailingAnchor.constraint(lessThanOrEqualTo: closeBtn.leadingAnchor, constant: -8),

      summaryCard.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 16),
      summaryCard.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -16),
      summaryCard.topAnchor.constraint(equalTo: headerView.bottomAnchor, constant: 8),

      summaryStack.leadingAnchor.constraint(equalTo: summaryCard.leadingAnchor, constant: 14),
      summaryStack.trailingAnchor.constraint(equalTo: summaryCard.trailingAnchor, constant: -14),
      summaryStack.topAnchor.constraint(equalTo: summaryCard.topAnchor, constant: 10),
      summaryStack.bottomAnchor.constraint(equalTo: summaryCard.bottomAnchor, constant: -10),

      tableView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      tableView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      tableView.topAnchor.constraint(equalTo: summaryCard.bottomAnchor, constant: 8),
      tableView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

      emptyLabel.centerXAnchor.constraint(equalTo: tableView.centerXAnchor),
      emptyLabel.centerYAnchor.constraint(equalTo: tableView.centerYAnchor),
      emptyLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
      emptyLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
    ])

    applyTheme(scheme: themeScheme, accent: accentColor, surface: surfaceColor, primary: primaryTextColor)
  }

  func applyTheme(scheme: String, accent: UIColor, surface: UIColor, primary: UIColor) {
    themeScheme = scheme
    accentColor = accent
    surfaceColor = surface
    primaryTextColor = primary
    guard isViewLoaded else { return }
    applySheetBackdrop(in: self, backdropView: &backdropView, scheme: scheme, surfaceColor: surface)
    applySheetContainerStyle()
    summaryCard.backgroundColor = (scheme == "dark")
      ? UIColor.white.withAlphaComponent(0.08)
      : UIColor.white.withAlphaComponent(0.58)
    titleLabel.textColor = primary
    summaryChapterLabel.textColor = primary
    summaryProgressBar.progressTintColor = accent
    if var cfg = closeButton?.configuration {
      cfg.baseForegroundColor = primary
      closeButton?.configuration = cfg
    }
    tableView.reloadData()
  }

  func apply(_ args: SyncReaderTocSheetArgs) {
    loadViewIfNeeded()
    titleLabel.text = args.title ?? "Contents"
    countLabel.text = args.countLabel ?? ""
    if let closeLabel = args.closeLabel, !closeLabel.isEmpty {
      closeButton?.accessibilityLabel = closeLabel
    }

    let chapter = args.chapterTitle ?? ""
    let book = args.bookTitle ?? ""
    let progressText = args.progressText ?? ""
    summaryChapterLabel.text = chapter.isEmpty ? book : chapter
    summaryProgressLabel.text = progressText
    summaryProgressLabel.isHidden = progressText.isEmpty
    summaryProgressBar.setProgress(Float(max(0.0, min(1.0, args.progressFraction ?? 0.0))), animated: false)
    summaryCard.isHidden = (summaryChapterLabel.text?.isEmpty ?? true) && progressText.isEmpty

    let nextItems = args.items ?? []
    let nextPage = args.currentPage ?? 1
    let dataChanged = nextItems != items || nextPage != currentPage
    items = nextItems
    currentPage = nextPage

    emptyLabel.text = args.emptyLabel ?? ""
    emptyLabel.isHidden = !items.isEmpty

    if dataChanged {
      tableView.reloadData()
    }
    if !hasScrolledToActive, let idx = items.firstIndex(where: { $0.page == currentPage }) {
      hasScrolledToActive = true
      DispatchQueue.main.async { [weak self] in
        guard let self = self, idx < self.items.count else { return }
        self.tableView.scrollToRow(at: IndexPath(row: idx, section: 0), at: .middle, animated: false)
      }
    }
  }

  func resetScrollFlag() {
    hasScrolledToActive = false
  }

  func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
    items.count
  }

  func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    guard let cell = tableView.dequeueReusableCell(
      withIdentifier: TocChapterCell.reuseId,
      for: indexPath
    ) as? TocChapterCell else {
      return UITableViewCell()
    }
    let item = items[indexPath.row]
    cell.configure(
      item: item,
      currentPage: currentPage,
      accent: accentColor,
      primaryText: primaryTextColor
    ) { [weak self] in
      let generator = UISelectionFeedbackGenerator()
      generator.selectionChanged()
      self?.onToggleExpand?(item.page)
    }
    return cell
  }

  func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    let item = items[indexPath.row]
    guard !(item.disabled ?? false) else { return }
    let generator = UIImpactFeedbackGenerator(style: .light)
    generator.impactOccurred()
    onNavigate?(item.page)
  }
}

// MARK: - Native Aa Typography Sheet View Controller

private final class NativeReaderTypographySheetVC: ReaderSheetViewController {
  private var backdropView: UIVisualEffectView?
  private let headerView = UIView()
  private let titleLabel = UILabel()
  private var closeButton: UIButton?
  private let scrollView = UIScrollView()
  private let contentStack = UIStackView()

  // Live theme
  private var accentColor: UIColor = .systemIndigo
  private var surfaceColor: UIColor = .systemBackground
  private var primaryTextColor: UIColor = .label

  // Section cards
  private let scopeCard = UIView()
  private let scopeTitleLabel = UILabel()
  private let scopeHintLabel = UILabel()
  private let scopeSwitch = UISwitch()

  private let flowCard = UIView()
  private let readingModeSeg = UISegmentedControl(items: ["Paginated", "Scrolling"])
  private let pageColumnsSeg = UISegmentedControl(items: ["1", "2"])
  private let singlePageHintLabel = UILabel()
  private let flowMenuRow = UIView()
  private let flowMenuLabel = UILabel()
  private let flowMenuButton = UIButton(type: .system)

  private let typeCard = UIView()
  private let fontSizeRow = UIStackView()
  private let fontDecButton = UIButton(type: .system)
  private let fontSizeValueLabel = UILabel()
  private let fontIncButton = UIButton(type: .system)
  private let themeSwatchesStack = UIStackView()
  private let fontPickersStack = UIStackView()
  private let latinFontRow = UIView()
  private let latinFontLabel = UILabel()
  private let latinFontButton = UIButton(type: .system)
  private let cjkFontRow = UIView()
  private let cjkFontLabel = UILabel()
  private let cjkFontButton = UIButton(type: .system)

  private let layoutCard = UIView()
  private let layoutSectionLabel = UILabel()
  private let lineSpacingTitle = UILabel()
  private let lineSpacingValue = UILabel()
  private let lineSpacingAutoBtn = UIButton(type: .system)
  private let lineSpacingSlider = UISlider()
  private let lineSpacingHint = UILabel()

  private let charSpacingTitle = UILabel()
  private let charSpacingValue = UILabel()
  private let charSpacingSlider = UISlider()

  private let wordSpacingTitle = UILabel()
  private let wordSpacingValue = UILabel()
  private let wordSpacingSlider = UISlider()

  private let marginsTitle = UILabel()
  private let marginsValue = UILabel()
  private let marginsSlider = UISlider()

  private let paragraphCard = UIView()
  private let paragraphSectionLabel = UILabel()
  private let justifyTitle = UILabel()
  private let justifyHint = UILabel()
  private let justifySwitch = UISwitch()
  private let paraSpacingTitle = UILabel()
  private let paraSpacingSeg = UISegmentedControl()
  private let indentTitle = UILabel()
  private let indentHint = UILabel()
  private let indentSwitch = UISwitch()
  private let paraExclusiveHint = UILabel()

  private let markersCard = UIView()
  private let markersSectionLabel = UILabel()
  private let lookupTitle = UILabel()
  private let lookupSwitch = UISwitch()
  private let newVocabTitle = UILabel()
  private let newVocabSwitch = UISwitch()
  private let learningTitle = UILabel()
  private let learningSwitch = UISwitch()

  private let learningCard = UIView()
  private let learningSectionLabel = UILabel()
  private let passiveTitle = UILabel()
  private let passiveHint = UILabel()
  private let passiveSwitch = UISwitch()
  private let passiveSettingsBtn = UIButton(type: .system)
  private let chapterEndTitle = UILabel()
  private let chapterEndHint = UILabel()
  private let chapterEndSwitch = UISwitch()

  private let overridesCard = UIView()
  private let overridesSectionLabel = UILabel()
  private let overridesHintLabel = UILabel()
  private let promoteBtn = UIButton(type: .system)
  private let restoreBtn = UIButton(type: .system)

  private let undoBanner = UIView()
  private let undoLabel = UILabel()
  private let undoBtn = UIButton(type: .system)

  private let clearCard = UIView()
  private let clearBtn = UIButton(type: .system)

  private var currentArgs: SyncReaderTypographySheetArgs?
  private var trackingSliders: Set<String> = []
  private var paraSpacingValues: [String] = []
  private var lastSliderEmitAt: [String: CFTimeInterval] = [:]

  var onAction: ((ReaderSettingsActionEvent) -> Void)?
  var onCloseTapped: (() -> Void)?

  override func viewDidLoad() {
    super.viewDidLoad()
    view.accessibilityIdentifier = "lantern.reader.typographySheet"

    headerView.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(headerView)

    titleLabel.translatesAutoresizingMaskIntoConstraints = false
    titleLabel.font = UIFont.systemFont(ofSize: 20, weight: .semibold)
    headerView.addSubview(titleLabel)

    let closeBtn = makeSheetCloseButton(
      accessibilityId: "lantern.reader.aa.close",
      accessibilityLabel: "Close",
      tint: primaryTextColor,
      accent: accentColor
    ) { [weak self] in
      self?.onCloseTapped?()
    }
    headerView.addSubview(closeBtn)
    closeButton = closeBtn

    scrollView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.alwaysBounceVertical = true
    scrollView.showsVerticalScrollIndicator = true
    view.addSubview(scrollView)

    contentStack.translatesAutoresizingMaskIntoConstraints = false
    contentStack.axis = .vertical
    contentStack.spacing = 12
    contentStack.layoutMargins = UIEdgeInsets(top: 8, left: 16, bottom: 28, right: 16)
    contentStack.isLayoutMarginsRelativeArrangement = true
    scrollView.addSubview(contentStack)

    NSLayoutConstraint.activate([
      headerView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      headerView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      headerView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
      headerView.heightAnchor.constraint(equalToConstant: 44),

      titleLabel.leadingAnchor.constraint(equalTo: headerView.leadingAnchor, constant: 20),
      titleLabel.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

      closeBtn.trailingAnchor.constraint(equalTo: headerView.trailingAnchor, constant: -16),
      closeBtn.centerYAnchor.constraint(equalTo: headerView.centerYAnchor),

      scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      scrollView.topAnchor.constraint(equalTo: headerView.bottomAnchor, constant: 4),
      scrollView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

      contentStack.leadingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.leadingAnchor),
      contentStack.trailingAnchor.constraint(equalTo: scrollView.contentLayoutGuide.trailingAnchor),
      contentStack.topAnchor.constraint(equalTo: scrollView.contentLayoutGuide.topAnchor),
      contentStack.bottomAnchor.constraint(equalTo: scrollView.contentLayoutGuide.bottomAnchor),
      contentStack.widthAnchor.constraint(equalTo: scrollView.frameLayoutGuide.widthAnchor),
    ])

    buildCards()
    applyTheme(scheme: themeScheme, accent: accentColor, surface: surfaceColor, primary: primaryTextColor)
  }

  private func styleCard(_ card: UIView) {
    card.translatesAutoresizingMaskIntoConstraints = false
    card.layer.cornerRadius = 16
    card.layer.cornerCurve = .continuous
    card.backgroundColor = UIColor.secondarySystemFill.withAlphaComponent(0.50)
  }

  private func makeCardStack(in card: UIView, spacing: CGFloat = 12) -> UIStackView {
    styleCard(card)
    let stack = UIStackView()
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.axis = .vertical
    stack.spacing = spacing
    card.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 14),
      stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -14),
      stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
      stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -12),
    ])
    return stack
  }

  private func makeToggleRow(title: UILabel, hint: UILabel?, toggle: UISwitch) -> UIStackView {
    title.font = UIFont.systemFont(ofSize: 15, weight: .medium)
    title.numberOfLines = 1
    let leftStack = UIStackView(arrangedSubviews: hint != nil ? [title, hint!] : [title])
    leftStack.axis = .vertical
    leftStack.spacing = 2
    if let hint = hint {
      hint.font = UIFont.systemFont(ofSize: 12, weight: .regular)
      hint.textColor = .secondaryLabel
      hint.numberOfLines = 2
    }
    toggle.setContentHuggingPriority(.required, for: .horizontal)
    toggle.setContentCompressionResistancePriority(.required, for: .horizontal)
    let row = UIStackView(arrangedSubviews: [leftStack, toggle])
    row.axis = .horizontal
    row.alignment = .center
    row.spacing = 12
    return row
  }

  private func configureMenuRow(container: UIView, label: UILabel, button: UIButton) {
    label.translatesAutoresizingMaskIntoConstraints = false
    label.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
    label.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.showsMenuAsPrimaryAction = true
    button.contentHorizontalAlignment = .trailing
    var cfg = UIButton.Configuration.plain()
    cfg.image = UIImage(
      systemName: "chevron.up.chevron.down",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 11, weight: .semibold)
    )
    cfg.imagePlacement = .trailing
    cfg.imagePadding = 5
    cfg.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 8, bottom: 6, trailing: 2)
    button.configuration = cfg
    container.addSubview(label)
    container.addSubview(button)
    NSLayoutConstraint.activate([
      container.heightAnchor.constraint(greaterThanOrEqualToConstant: 36),
      label.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      label.centerYAnchor.constraint(equalTo: container.centerYAnchor),
      button.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      button.centerYAnchor.constraint(equalTo: container.centerYAnchor),
      button.leadingAnchor.constraint(greaterThanOrEqualTo: label.trailingAnchor, constant: 12),
    ])
  }

  private func makeSliderBlock(
    title: UILabel,
    valueLabel: UILabel,
    extraButton: UIButton? = nil,
    slider: UISlider,
    hint: UILabel? = nil,
    key: String,
    min: Float,
    max: Float
  ) -> UIStackView {
    title.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
    valueLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 13.5, weight: .medium)
    valueLabel.textColor = .secondaryLabel
    let rightItems: [UIView] = extraButton != nil ? [valueLabel, extraButton!] : [valueLabel]
    let rightStack = UIStackView(arrangedSubviews: rightItems)
    rightStack.axis = .horizontal
    rightStack.alignment = .center
    rightStack.spacing = 8

    let topRow = UIStackView(arrangedSubviews: [title, rightStack])
    topRow.axis = .horizontal
    topRow.alignment = .center
    topRow.distribution = .equalSpacing

    slider.minimumValue = min
    slider.maximumValue = max
    slider.isContinuous = true
    slider.accessibilityIdentifier = "lantern.reader.aa.slider.\(key)"
    slider.addAction(UIAction { [weak self] _ in
      self?.trackingSliders.insert(key)
    }, for: .touchDown)
    slider.addAction(UIAction { [weak self] _ in
      self?.handleSliderChanged(key: key, slider: slider, commit: false)
    }, for: .valueChanged)
    slider.addAction(UIAction { [weak self] _ in
      self?.trackingSliders.remove(key)
      self?.handleSliderChanged(key: key, slider: slider, commit: true)
    }, for: [.touchUpInside, .touchUpOutside, .touchCancel])

    var subviews: [UIView] = [topRow, slider]
    if let hint = hint {
      hint.font = UIFont.systemFont(ofSize: 12, weight: .regular)
      hint.textColor = .secondaryLabel
      hint.numberOfLines = 2
      subviews.append(hint)
    }
    let block = UIStackView(arrangedSubviews: subviews)
    block.axis = .vertical
    block.spacing = 4
    return block
  }

  private func makeSectionHeader(_ label: UILabel) {
    label.font = UIFont.systemFont(ofSize: 12, weight: .semibold)
    label.textColor = .secondaryLabel
  }

  private func buildCards() {
    // 1. Scope card
    let scopeStack = makeCardStack(in: scopeCard, spacing: 6)
    scopeSwitch.accessibilityIdentifier = "lantern.reader.aa.onlyThisBook"
    scopeSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "toggleScope",
        key: "onlyThisBook",
        stringValue: nil,
        numberValue: nil,
        boolValue: self.scopeSwitch.isOn
      ))
    }, for: .valueChanged)
    scopeStack.addArrangedSubview(makeToggleRow(title: scopeTitleLabel, hint: scopeHintLabel, toggle: scopeSwitch))
    contentStack.addArrangedSubview(scopeCard)

    // 2. Flow card (Reading Mode + iPad Page Columns + Animation / Chapter Join)
    let flowStack = makeCardStack(in: flowCard, spacing: 10)
    readingModeSeg.accessibilityIdentifier = "lantern.reader.aa.readingMode"
    readingModeSeg.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      let mode = self.readingModeSeg.selectedSegmentIndex == 1 ? "scrolling" : "paginated"
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "readingMode",
        stringValue: mode,
        numberValue: nil,
        boolValue: nil
      ))
    }, for: .valueChanged)
    flowStack.addArrangedSubview(readingModeSeg)

    pageColumnsSeg.accessibilityIdentifier = "lantern.reader.aa.pageColumns"
    pageColumnsSeg.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      let cols = self.pageColumnsSeg.selectedSegmentIndex == 1 ? 2.0 : 1.0
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "pageColumns",
        stringValue: nil,
        numberValue: cols,
        boolValue: nil
      ))
    }, for: .valueChanged)
    flowStack.addArrangedSubview(pageColumnsSeg)

    singlePageHintLabel.font = UIFont.systemFont(ofSize: 12, weight: .regular)
    singlePageHintLabel.textColor = .secondaryLabel
    singlePageHintLabel.numberOfLines = 2
    flowStack.addArrangedSubview(singlePageHintLabel)

    configureMenuRow(container: flowMenuRow, label: flowMenuLabel, button: flowMenuButton)
    flowMenuButton.accessibilityIdentifier = "lantern.reader.aa.flowMenu"
    flowStack.addArrangedSubview(flowMenuRow)
    contentStack.addArrangedSubview(flowCard)

    // 3. Typography & Theme card
    let typeStack = makeCardStack(in: typeCard, spacing: 14)

    fontSizeRow.axis = .horizontal
    fontSizeRow.distribution = .fillEqually
    fontSizeRow.alignment = .fill
    fontSizeRow.spacing = 8
    fontSizeRow.heightAnchor.constraint(equalToConstant: 44).isActive = true

    var decCfg = UIButton.Configuration.filled()
    decCfg.cornerStyle = .capsule
    decCfg.baseBackgroundColor = UIColor.tertiarySystemFill
    decCfg.attributedTitle = AttributedString("A-", attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 16, weight: .semibold)]))
    fontDecButton.configuration = decCfg
    fontDecButton.accessibilityIdentifier = "lantern.reader.aa.fontDec"
    fontDecButton.addAction(UIAction { [weak self] _ in
      self?.stepFontSize(deltaSign: -1)
    }, for: .touchUpInside)

    fontSizeValueLabel.font = UIFont.monospacedDigitSystemFont(ofSize: 15, weight: .semibold)
    fontSizeValueLabel.textAlignment = .center

    var incCfg = UIButton.Configuration.filled()
    incCfg.cornerStyle = .capsule
    incCfg.baseBackgroundColor = UIColor.tertiarySystemFill
    incCfg.attributedTitle = AttributedString("A+", attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 19, weight: .semibold)]))
    fontIncButton.configuration = incCfg
    fontIncButton.accessibilityIdentifier = "lantern.reader.aa.fontInc"
    fontIncButton.addAction(UIAction { [weak self] _ in
      self?.stepFontSize(deltaSign: 1)
    }, for: .touchUpInside)

    fontSizeRow.addArrangedSubview(fontDecButton)
    fontSizeRow.addArrangedSubview(fontSizeValueLabel)
    fontSizeRow.addArrangedSubview(fontIncButton)
    typeStack.addArrangedSubview(fontSizeRow)

    themeSwatchesStack.axis = .horizontal
    themeSwatchesStack.distribution = .fillEqually
    themeSwatchesStack.alignment = .top
    themeSwatchesStack.spacing = 4
    typeStack.addArrangedSubview(themeSwatchesStack)

    fontPickersStack.axis = .vertical
    fontPickersStack.spacing = 4
    configureMenuRow(container: latinFontRow, label: latinFontLabel, button: latinFontButton)
    latinFontButton.accessibilityIdentifier = "lantern.reader.aa.latinFont"
    configureMenuRow(container: cjkFontRow, label: cjkFontLabel, button: cjkFontButton)
    cjkFontButton.configuration?.titleLineBreakMode = .byTruncatingTail
    cjkFontButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    cjkFontButton.accessibilityIdentifier = "lantern.reader.aa.cjkFont"
    fontPickersStack.addArrangedSubview(latinFontRow)
    fontPickersStack.addArrangedSubview(cjkFontRow)
    typeStack.addArrangedSubview(fontPickersStack)

    contentStack.addArrangedSubview(typeCard)

    // 4. Layout Sliders card
    let layoutStack = makeCardStack(in: layoutCard, spacing: 12)
    makeSectionHeader(layoutSectionLabel)
    layoutStack.addArrangedSubview(layoutSectionLabel)

    var autoCfg = UIButton.Configuration.plain()
    autoCfg.contentInsets = NSDirectionalEdgeInsets(top: 2, leading: 6, bottom: 2, trailing: 6)
    lineSpacingAutoBtn.configuration = autoCfg
    lineSpacingAutoBtn.addAction(UIAction { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "lineSpacing",
        stringValue: "auto",
        numberValue: nil,
        boolValue: nil
      ))
    }, for: .touchUpInside)

    layoutStack.addArrangedSubview(makeSliderBlock(
      title: lineSpacingTitle,
      valueLabel: lineSpacingValue,
      extraButton: lineSpacingAutoBtn,
      slider: lineSpacingSlider,
      hint: lineSpacingHint,
      key: "lineSpacing",
      min: 1.0,
      max: 3.0
    ))
    layoutStack.addArrangedSubview(makeSliderBlock(
      title: charSpacingTitle,
      valueLabel: charSpacingValue,
      slider: charSpacingSlider,
      key: "charSpacing",
      min: -5.0,
      max: 20.0
    ))
    layoutStack.addArrangedSubview(makeSliderBlock(
      title: wordSpacingTitle,
      valueLabel: wordSpacingValue,
      slider: wordSpacingSlider,
      key: "wordSpacing",
      min: -10.0,
      max: 50.0
    ))
    layoutStack.addArrangedSubview(makeSliderBlock(
      title: marginsTitle,
      valueLabel: marginsValue,
      slider: marginsSlider,
      key: "margins",
      min: 0.0,
      max: 30.0
    ))
    contentStack.addArrangedSubview(layoutCard)

    // 5. Paragraph card
    let paraStack = makeCardStack(in: paragraphCard, spacing: 12)
    makeSectionHeader(paragraphSectionLabel)
    paraStack.addArrangedSubview(paragraphSectionLabel)

    justifySwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "textJustification",
        stringValue: nil,
        numberValue: nil,
        boolValue: self.justifySwitch.isOn
      ))
    }, for: .valueChanged)
    paraStack.addArrangedSubview(makeToggleRow(title: justifyTitle, hint: justifyHint, toggle: justifySwitch))

    paraSpacingTitle.font = UIFont.systemFont(ofSize: 14.5, weight: .medium)
    paraSpacingSeg.apportionsSegmentWidthsByContent = true
    paraSpacingSeg.setTitleTextAttributes([.font: UIFont.systemFont(ofSize: 12, weight: .medium)], for: .normal)
    paraSpacingSeg.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      let idx = self.paraSpacingSeg.selectedSegmentIndex
      guard idx >= 0, idx < self.paraSpacingValues.count else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "paragraphSpacing",
        stringValue: self.paraSpacingValues[idx],
        numberValue: nil,
        boolValue: nil
      ))
    }, for: .valueChanged)
    let paraSpacingBox = UIStackView(arrangedSubviews: [paraSpacingTitle, paraSpacingSeg])
    paraSpacingBox.axis = .vertical
    paraSpacingBox.spacing = 6
    paraStack.addArrangedSubview(paraSpacingBox)

    indentSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch",
        key: "firstLineIndent",
        stringValue: nil,
        numberValue: nil,
        boolValue: self.indentSwitch.isOn
      ))
    }, for: .valueChanged)
    paraStack.addArrangedSubview(makeToggleRow(title: indentTitle, hint: indentHint, toggle: indentSwitch))

    paraExclusiveHint.font = UIFont.systemFont(ofSize: 12, weight: .regular)
    paraExclusiveHint.textColor = .secondaryLabel
    paraExclusiveHint.numberOfLines = 2
    paraStack.addArrangedSubview(paraExclusiveHint)
    contentStack.addArrangedSubview(paragraphCard)

    // 6. Word markers card
    let markersStack = makeCardStack(in: markersCard, spacing: 10)
    makeSectionHeader(markersSectionLabel)
    markersStack.addArrangedSubview(markersSectionLabel)
    lookupSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch", key: "showLookupMarkers", stringValue: nil, numberValue: nil, boolValue: self.lookupSwitch.isOn
      ))
    }, for: .valueChanged)
    newVocabSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch", key: "showNewVocabMarkers", stringValue: nil, numberValue: nil, boolValue: self.newVocabSwitch.isOn
      ))
    }, for: .valueChanged)
    learningSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch", key: "showLearningMarkers", stringValue: nil, numberValue: nil, boolValue: self.learningSwitch.isOn
      ))
    }, for: .valueChanged)
    markersStack.addArrangedSubview(makeToggleRow(title: lookupTitle, hint: nil, toggle: lookupSwitch))
    markersStack.addArrangedSubview(makeToggleRow(title: newVocabTitle, hint: nil, toggle: newVocabSwitch))
    markersStack.addArrangedSubview(makeToggleRow(title: learningTitle, hint: nil, toggle: learningSwitch))
    contentStack.addArrangedSubview(markersCard)

    // 7. Learning card
    let learningStack = makeCardStack(in: learningCard, spacing: 10)
    makeSectionHeader(learningSectionLabel)
    learningStack.addArrangedSubview(learningSectionLabel)
    passiveSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "passiveVocab", key: nil, stringValue: nil, numberValue: nil, boolValue: self.passiveSwitch.isOn
      ))
    }, for: .valueChanged)
    learningStack.addArrangedSubview(makeToggleRow(title: passiveTitle, hint: passiveHint, toggle: passiveSwitch))

    var pvCfg = UIButton.Configuration.plain()
    pvCfg.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 8)
    passiveSettingsBtn.configuration = pvCfg
    passiveSettingsBtn.contentHorizontalAlignment = .leading
    passiveSettingsBtn.addAction(UIAction { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "openPassiveVocabSettings", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
      ))
    }, for: .touchUpInside)
    learningStack.addArrangedSubview(passiveSettingsBtn)

    chapterEndSwitch.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.onAction?(ReaderSettingsActionEvent(
        kind: "patch", key: "chapterEndReviewHint", stringValue: nil, numberValue: nil, boolValue: self.chapterEndSwitch.isOn
      ))
    }, for: .valueChanged)
    learningStack.addArrangedSubview(makeToggleRow(title: chapterEndTitle, hint: chapterEndHint, toggle: chapterEndSwitch))
    contentStack.addArrangedSubview(learningCard)

    // 8. Per-book overrides card
    let overridesStack = makeCardStack(in: overridesCard, spacing: 8)
    makeSectionHeader(overridesSectionLabel)
    overridesHintLabel.font = UIFont.systemFont(ofSize: 12, weight: .regular)
    overridesHintLabel.textColor = .secondaryLabel
    overridesHintLabel.numberOfLines = 2
    var promCfg = UIButton.Configuration.tinted()
    promCfg.cornerStyle = .capsule
    promoteBtn.configuration = promCfg
    promoteBtn.addAction(UIAction { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "promoteOverrides", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
      ))
    }, for: .touchUpInside)
    var restCfg = UIButton.Configuration.plain()
    restCfg.cornerStyle = .capsule
    restoreBtn.configuration = restCfg
    restoreBtn.addAction(UIAction { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "restoreOverrides", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
      ))
    }, for: .touchUpInside)
    overridesStack.addArrangedSubview(overridesSectionLabel)
    overridesStack.addArrangedSubview(overridesHintLabel)
    overridesStack.addArrangedSubview(promoteBtn)
    overridesStack.addArrangedSubview(restoreBtn)
    contentStack.addArrangedSubview(overridesCard)

    // Undo banner
    styleCard(undoBanner)
    undoLabel.font = UIFont.systemFont(ofSize: 13, weight: .medium)
    undoLabel.numberOfLines = 2
    var undoCfg = UIButton.Configuration.plain()
    undoCfg.contentInsets = NSDirectionalEdgeInsets(top: 4, leading: 8, bottom: 4, trailing: 4)
    undoBtn.configuration = undoCfg
    undoBtn.setContentHuggingPriority(.required, for: .horizontal)
    undoBtn.addAction(UIAction { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "undoScope", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
      ))
    }, for: .touchUpInside)
    let undoRow = UIStackView(arrangedSubviews: [undoLabel, undoBtn])
    undoRow.translatesAutoresizingMaskIntoConstraints = false
    undoRow.axis = .horizontal
    undoRow.alignment = .center
    undoRow.spacing = 8
    undoBanner.addSubview(undoRow)
    NSLayoutConstraint.activate([
      undoRow.leadingAnchor.constraint(equalTo: undoBanner.leadingAnchor, constant: 14),
      undoRow.trailingAnchor.constraint(equalTo: undoBanner.trailingAnchor, constant: -14),
      undoRow.topAnchor.constraint(equalTo: undoBanner.topAnchor, constant: 10),
      undoRow.bottomAnchor.constraint(equalTo: undoBanner.bottomAnchor, constant: -10),
    ])
    contentStack.addArrangedSubview(undoBanner)

    // 9. Clear lookup marks card
    let clearStack = makeCardStack(in: clearCard, spacing: 4)
    var clearCfg = UIButton.Configuration.plain()
    clearCfg.image = UIImage(
      systemName: "trash",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 14, weight: .medium)
    )
    clearCfg.imagePadding = 6
    clearCfg.baseForegroundColor = .systemRed
    clearBtn.configuration = clearCfg
    clearBtn.contentHorizontalAlignment = .leading
    clearBtn.addAction(UIAction { [weak self] _ in
      self?.presentClearLookupConfirmation()
    }, for: .touchUpInside)
    clearStack.addArrangedSubview(clearBtn)
    contentStack.addArrangedSubview(clearCard)
  }

  private func stepFontSize(deltaSign: Int) {
    guard let args = currentArgs else { return }
    let step = max(1, args.fontSizeStep ?? 1)
    let minVal = args.fontSizeMin ?? 12
    let maxVal = args.fontSizeMax ?? 36
    let cur = args.fontSize ?? 18
    let next = max(minVal, min(maxVal, cur + deltaSign * step))
    guard next != cur else { return }
    let gen = UISelectionFeedbackGenerator()
    gen.selectionChanged()
    fontSizeValueLabel.text = "\(next)px"
    onAction?(ReaderSettingsActionEvent(
      kind: "patch",
      key: "fontSize",
      stringValue: nil,
      numberValue: Double(next),
      boolValue: nil
    ))
  }

  private func handleSliderChanged(key: String, slider: UISlider, commit: Bool) {
    let value: Double
    switch key {
    case "lineSpacing":
      value = (Double(slider.value) * 10.0).rounded() / 10.0
      lineSpacingValue.text = String(format: "%.1f", value)
      lineSpacingAutoBtn.isHidden = false
      lineSpacingHint.isHidden = true
    case "charSpacing":
      value = Double(slider.value.rounded())
      charSpacingValue.text = "\(Int(value))%"
    case "wordSpacing":
      value = Double(slider.value.rounded())
      wordSpacingValue.text = "\(Int(value))%"
    case "margins":
      value = Double(slider.value.rounded())
      marginsValue.text = "\(Int(value))%"
    default:
      return
    }
    let now = CACurrentMediaTime()
    if !commit, let last = lastSliderEmitAt[key], now - last < 0.05 {
      return
    }
    lastSliderEmitAt[key] = now
    onAction?(ReaderSettingsActionEvent(
      kind: "patch",
      key: key,
      stringValue: nil,
      numberValue: value,
      boolValue: nil
    ))
  }

  private func presentClearLookupConfirmation() {
    guard let args = currentArgs else { return }
    let style: UIAlertController.Style = traitCollection.horizontalSizeClass == .regular ? .alert : .actionSheet
    let alert = UIAlertController(
      title: args.clearLookupMarksLabel ?? "Clear lookup marks",
      message: args.clearLookupMarksConfirm,
      preferredStyle: style
    )
    alert.addAction(UIAlertAction(title: args.cancelLabel ?? "Cancel", style: .cancel))
    alert.addAction(UIAlertAction(
      title: args.clearLookupMarksActionLabel ?? "Clear",
      style: .destructive
    ) { [weak self] _ in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "clearLookupMarks", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
      ))
    })
    present(alert, animated: true)
  }

  func applyTheme(scheme: String, accent: UIColor, surface: UIColor, primary: UIColor) {
    themeScheme = scheme
    accentColor = accent
    surfaceColor = surface
    primaryTextColor = primary
    guard isViewLoaded else { return }
    applySheetBackdrop(in: self, backdropView: &backdropView, scheme: scheme, surfaceColor: surface)
    applySheetContainerStyle()

    let cardFill = (scheme == "dark")
      ? UIColor.white.withAlphaComponent(0.08)
      : UIColor.white.withAlphaComponent(0.58)
    for card in [
      scopeCard, flowCard, typeCard, layoutCard, paragraphCard,
      markersCard, learningCard, overridesCard, clearCard,
    ] {
      card.backgroundColor = cardFill
    }

    titleLabel.textColor = primary
    for lbl in [
      scopeTitleLabel, flowMenuLabel, fontSizeValueLabel, latinFontLabel, cjkFontLabel,
      lineSpacingTitle, charSpacingTitle, wordSpacingTitle, marginsTitle,
      justifyTitle, paraSpacingTitle, indentTitle, lookupTitle, newVocabTitle, learningTitle,
      passiveTitle, chapterEndTitle, undoLabel,
    ] {
      lbl.textColor = primary
    }
    if var cfg = closeButton?.configuration {
      cfg.baseForegroundColor = primary
      closeButton?.configuration = cfg
    }
    let pillBg = (scheme == "dark")
      ? UIColor.white.withAlphaComponent(0.12)
      : UIColor.black.withAlphaComponent(0.06)
    for (btn, label) in [(fontDecButton, "A-"), (fontIncButton, "A+")] {
      if var cfg = btn.configuration {
        cfg.baseForegroundColor = primary
        cfg.baseBackgroundColor = pillBg
        cfg.attributedTitle = AttributedString(
          label,
          attributes: AttributeContainer([
            .font: UIFont.systemFont(ofSize: 16, weight: .semibold),
            .foregroundColor: primary,
          ])
        )
        btn.configuration = cfg
      }
    }
    for toggle in [scopeSwitch, justifySwitch, indentSwitch, lookupSwitch, newVocabSwitch, learningSwitch, passiveSwitch, chapterEndSwitch] {
      toggle.onTintColor = accent
    }
    for slider in [lineSpacingSlider, charSpacingSlider, wordSpacingSlider, marginsSlider] {
      slider.minimumTrackTintColor = accent
    }
    for btn in [flowMenuButton, latinFontButton, cjkFontButton] {
      btn.tintColor = primary
      if var cfg = btn.configuration {
        cfg.baseForegroundColor = primary
        btn.configuration = cfg
      }
    }
    for btn in [lineSpacingAutoBtn, passiveSettingsBtn, promoteBtn, restoreBtn, undoBtn] {
      btn.tintColor = accent
    }
  }

  func apply(_ args: SyncReaderTypographySheetArgs) {
    loadViewIfNeeded()
    currentArgs = args

    titleLabel.text = args.title ?? "Typography"
    if let closeLabel = args.closeLabel, !closeLabel.isEmpty {
      closeButton?.accessibilityLabel = closeLabel
    }

    // 1. Scope
    scopeCard.isHidden = !(args.hasBookId ?? false)
    scopeTitleLabel.text = args.onlyThisBookLabel ?? ""
    scopeHintLabel.text = args.onlyThisBookHint ?? ""
    scopeSwitch.setOn(args.onlyThisBook ?? false, animated: false)

    // 2. Flow
    flowCard.isHidden = !(args.supportsContinuousScroll ?? false)
    readingModeSeg.setTitle(args.pageTurningLabel ?? "Pages", forSegmentAt: 0)
    readingModeSeg.setTitle(args.scrollingLabel ?? "Scroll", forSegmentAt: 1)
    readingModeSeg.selectedSegmentIndex = (args.readingMode == "scrolling") ? 1 : 0

    let showCols = args.showPageColumns ?? false
    pageColumnsSeg.isHidden = !showCols
    if showCols {
      pageColumnsSeg.setTitle(args.singlePageLabel ?? "1 Page", forSegmentAt: 0)
      pageColumnsSeg.setTitle(args.twoPagesLabel ?? "2 Pages", forSegmentAt: 1)
      pageColumnsSeg.selectedSegmentIndex = (args.pageColumns == 2) ? 1 : 0
    }
    let spHint = args.singlePageHint ?? ""
    singlePageHintLabel.text = spHint
    singlePageHintLabel.isHidden = !showCols || spHint.isEmpty

    flowMenuLabel.text = args.flowMenuLabel ?? ""
    let flowKey = (args.readingMode == "scrolling") ? "scrollChapterJoin" : "pageTurnAnimation"
    applyPullDownMenu(
      button: flowMenuButton,
      options: args.flowMenuOptions ?? [],
      selectedValue: args.flowMenuValue ?? ""
    ) { [weak self] value in
      self?.onAction?(ReaderSettingsActionEvent(
        kind: "patch", key: flowKey, stringValue: value, numberValue: nil, boolValue: nil
      ))
    }

    // 3. Font size + Themes + Font pickers
    let reflow = args.supportsReflowSettings ?? false
    fontSizeRow.isHidden = !reflow
    if reflow {
      let cur = args.fontSize ?? 18
      let minVal = args.fontSizeMin ?? 12
      let maxVal = args.fontSizeMax ?? 36
      fontSizeValueLabel.text = "\(cur)px"
      fontDecButton.isEnabled = cur > minVal
      fontIncButton.isEnabled = cur < maxVal
      fontDecButton.alpha = cur > minVal ? 1.0 : 0.4
      fontIncButton.alpha = cur < maxVal ? 1.0 : 0.4
    }

    rebuildThemeSwatches(args.themes ?? [], selectedId: args.theme ?? "original")

    fontPickersStack.isHidden = !reflow
    if reflow {
      latinFontLabel.text = args.latinFontLabel ?? "Latin"
      applyPullDownMenu(
        button: latinFontButton,
        options: args.latinFontOptions ?? [],
        selectedValue: args.latinFont ?? ""
      ) { [weak self] value in
        self?.onAction?(ReaderSettingsActionEvent(
          kind: "patch", key: "font", stringValue: value, numberValue: nil, boolValue: nil
        ))
      }
      cjkFontLabel.text = args.cjkFontLabel ?? "CJK"
      applyPullDownMenu(
        button: cjkFontButton,
        options: args.cjkFontOptions ?? [],
        selectedValue: args.cjkFont ?? ""
      ) { [weak self] value in
        self?.onAction?(ReaderSettingsActionEvent(
          kind: "patch", key: "cjkFont", stringValue: value, numberValue: nil, boolValue: nil
        ))
      }
    }

    // 4. Layout sliders
    layoutCard.isHidden = !reflow
    if reflow {
      layoutSectionLabel.text = (args.layoutSectionLabel ?? "LAYOUT").uppercased()
      lineSpacingTitle.text = args.lineSpacingLabel ?? "Line spacing"
      let isAuto = args.lineSpacingAuto ?? true
      let lsVal = args.lineSpacingValue ?? 1.7
      if !trackingSliders.contains("lineSpacing") {
        lineSpacingSlider.value = Float(lsVal)
        lineSpacingValue.text = isAuto ? (args.lineSpacingAutoLabel ?? "Auto") : String(format: "%.1f", lsVal)
      }
      lineSpacingAutoBtn.isHidden = isAuto
      if var cfg = lineSpacingAutoBtn.configuration {
        cfg.attributedTitle = AttributedString(
          args.lineSpacingAutoLabel ?? "Auto",
          attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 12.5, weight: .medium)])
        )
        lineSpacingAutoBtn.configuration = cfg
      }
      let autoHint = args.lineSpacingAutoHint ?? ""
      lineSpacingHint.text = autoHint
      lineSpacingHint.isHidden = !isAuto || autoHint.isEmpty

      charSpacingTitle.text = args.charSpacingLabel ?? "Character spacing"
      let cs = args.charSpacing ?? 0
      if !trackingSliders.contains("charSpacing") {
        charSpacingSlider.value = Float(cs)
        charSpacingValue.text = "\(cs)%"
      }

      wordSpacingTitle.text = args.wordSpacingLabel ?? "Word spacing"
      let ws = args.wordSpacing ?? 0
      if !trackingSliders.contains("wordSpacing") {
        wordSpacingSlider.value = Float(ws)
        wordSpacingValue.text = "\(ws)%"
      }

      marginsTitle.text = args.marginsLabel ?? "Margins"
      let mg = args.margins ?? 10
      if !trackingSliders.contains("margins") {
        marginsSlider.value = Float(mg)
        marginsValue.text = "\(mg)%"
      }
    }

    // 5. Paragraph
    paragraphCard.isHidden = !reflow
    if reflow {
      paragraphSectionLabel.text = (args.paragraphSectionLabel ?? "PARAGRAPH").uppercased()
      justifyTitle.text = args.justifyLabel ?? "Justify"
      justifyHint.text = args.justifyHint ?? ""
      justifySwitch.setOn(args.textJustification ?? false, animated: false)

      paraSpacingTitle.text = args.paragraphSpacingLabel ?? "Paragraph spacing"
      let opts = args.paragraphSpacingOptions ?? []
      let newVals = opts.map(\.value)
      if newVals != paraSpacingValues {
        paraSpacingValues = newVals
        paraSpacingSeg.removeAllSegments()
        for (idx, opt) in opts.enumerated() {
          paraSpacingSeg.insertSegment(withTitle: opt.label, at: idx, animated: false)
        }
      }
      if let selIdx = paraSpacingValues.firstIndex(of: args.paragraphSpacing ?? "original") {
        paraSpacingSeg.selectedSegmentIndex = selIdx
      }

      indentTitle.text = args.firstLineIndentLabel ?? "First-line indent"
      indentHint.text = args.firstLineIndentHint ?? ""
      indentSwitch.setOn(args.firstLineIndent ?? false, animated: false)

      let excl = args.paragraphExclusiveHint ?? ""
      paraExclusiveHint.text = excl
      paraExclusiveHint.isHidden = excl.isEmpty
    }

    // 6. Word markers
    let markers = args.supportsWordMarkers ?? false
    markersCard.isHidden = !markers
    if markers {
      markersSectionLabel.text = (args.wordMarkersSectionLabel ?? "WORD MARKERS").uppercased()
      lookupTitle.text = args.lookupMarkersLabel ?? "Looked up"
      lookupSwitch.setOn(args.showLookupMarkers ?? false, animated: false)
      newVocabTitle.text = args.newVocabMarkersLabel ?? "New words"
      newVocabSwitch.setOn(args.showNewVocabMarkers ?? false, animated: false)
      learningTitle.text = args.learningMarkersLabel ?? "Learning"
      learningSwitch.setOn(args.showLearningMarkers ?? false, animated: false)
    }

    // 7. Learning
    learningSectionLabel.text = (args.learningSectionLabel ?? "LEARNING").uppercased()
    passiveTitle.text = args.passiveVocabLabel ?? "Passive vocabulary"
    passiveHint.text = args.passiveVocabHint ?? ""
    let pvAvail = args.passiveVocabAvailable ?? false
    passiveSwitch.isEnabled = pvAvail
    passiveSwitch.setOn(args.passiveVocabEnabled ?? false, animated: false)
    let pvSettingsLabel = args.passiveVocabSettingsLabel ?? ""
    passiveSettingsBtn.isHidden = !pvAvail || pvSettingsLabel.isEmpty
    if var cfg = passiveSettingsBtn.configuration {
      cfg.attributedTitle = AttributedString(
        pvSettingsLabel,
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 13, weight: .medium)])
      )
      passiveSettingsBtn.configuration = cfg
    }
    chapterEndTitle.text = args.chapterEndHintLabel ?? "Chapter-end review"
    chapterEndHint.text = args.chapterEndHintDesc ?? ""
    chapterEndSwitch.setOn(args.chapterEndReviewHint ?? false, animated: false)

    // 8. Overrides + Undo
    let overrideCount = args.overrideCount ?? 0
    let canPromote = args.canPromote ?? false
    let canRestore = args.canRestore ?? false
    overridesCard.isHidden = !(overrideCount > 0 && (canPromote || canRestore))
    overridesSectionLabel.text = args.overrideSectionLabel ?? ""
    overridesHintLabel.text = args.overrideManageHint ?? ""
    let busy = args.scopeBusy ?? false
    promoteBtn.isHidden = !canPromote
    promoteBtn.isEnabled = !busy
    if var cfg = promoteBtn.configuration {
      cfg.attributedTitle = AttributedString(
        args.promoteLabel ?? "",
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 14, weight: .medium)])
      )
      promoteBtn.configuration = cfg
    }
    restoreBtn.isHidden = !canRestore
    restoreBtn.isEnabled = !busy
    if var cfg = restoreBtn.configuration {
      cfg.attributedTitle = AttributedString(
        args.restoreAllLabel ?? "",
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 14, weight: .medium)])
      )
      restoreBtn.configuration = cfg
    }

    let undoText = args.undoLabel ?? ""
    undoBanner.isHidden = undoText.isEmpty
    undoLabel.text = undoText
    undoBtn.isEnabled = !busy
    if var cfg = undoBtn.configuration {
      cfg.attributedTitle = AttributedString(
        args.undoButtonLabel ?? "Undo",
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 13.5, weight: .semibold)])
      )
      undoBtn.configuration = cfg
    }

    // 9. Clear lookup marks
    clearCard.isHidden = !(args.canClearLookupMarks ?? false)
    if var cfg = clearBtn.configuration {
      cfg.attributedTitle = AttributedString(
        args.clearLookupMarksLabel ?? "Clear lookup marks",
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 14.5, weight: .medium)])
      )
      clearBtn.configuration = cfg
    }
  }

  private func applyPullDownMenu(
    button: UIButton,
    options: [ReaderSelectOptionArgs],
    selectedValue: String,
    onSelect: @escaping (String) -> Void
  ) {
    let selectedLabel = options.first(where: { $0.value == selectedValue })?.label ?? selectedValue
    if var cfg = button.configuration {
      cfg.attributedTitle = AttributedString(
        selectedLabel,
        attributes: AttributeContainer([.font: UIFont.systemFont(ofSize: 14, weight: .medium)])
      )
      button.configuration = cfg
    }
    func action(_ opt: ReaderSelectOptionArgs) -> UIAction {
      var attrs: UIMenuElement.Attributes = []
      if opt.disabled ?? false {
        attrs.insert(.disabled)
      }
      return UIAction(
        title: opt.label,
        attributes: attrs,
        state: opt.value == selectedValue ? .on : .off
      ) { _ in
        onSelect(opt.value)
      }
    }
    var children: [UIMenuElement] = []
    var remaining = options[...]
    while let first = remaining.first {
      if let group = first.group {
        let section = remaining.prefix { $0.group == group }
        children.append(UIMenu(title: group, options: .displayInline, children: section.map(action)))
        remaining = remaining.dropFirst(section.count)
      } else {
        children.append(action(first))
        remaining = remaining.dropFirst()
      }
    }
    button.menu = UIMenu(children: children)
  }

  private func rebuildThemeSwatches(_ themes: [ReaderThemeOptionArgs], selectedId: String) {
    for sub in themeSwatchesStack.arrangedSubviews {
      themeSwatchesStack.removeArrangedSubview(sub)
      sub.removeFromSuperview()
    }
    for item in themes {
      let isSelected = item.id == selectedId
      let col = UIStackView()
      col.axis = .vertical
      col.alignment = .center
      col.spacing = 5

      let swatchBtn = UIButton(type: .system)
      swatchBtn.translatesAutoresizingMaskIntoConstraints = false
      swatchBtn.backgroundColor = GlassSurface.color(fromHex: item.fillHex) ?? .systemBackground
      swatchBtn.layer.cornerRadius = 17
      swatchBtn.layer.borderWidth = isSelected ? 2.5 : 1.0
      swatchBtn.layer.borderColor = isSelected
        ? accentColor.cgColor
        : UIColor.separator.withAlphaComponent(0.55).cgColor
      swatchBtn.accessibilityIdentifier = "lantern.reader.aa.theme.\(item.id)"
      swatchBtn.accessibilityLabel = item.label
      NSLayoutConstraint.activate([
        swatchBtn.widthAnchor.constraint(equalToConstant: 34),
        swatchBtn.heightAnchor.constraint(equalToConstant: 34),
      ])
      if isSelected {
        let check = UIImage(
          systemName: "checkmark",
          withConfiguration: UIImage.SymbolConfiguration(pointSize: 13, weight: .bold)
        )
        swatchBtn.setImage(check, for: .normal)
        swatchBtn.tintColor = (item.isDark ?? false) ? .white : accentColor
      }
      let themeId = item.id
      swatchBtn.addAction(UIAction { [weak self] _ in
        let gen = UISelectionFeedbackGenerator()
        gen.selectionChanged()
        self?.onAction?(ReaderSettingsActionEvent(
          kind: "patch", key: "theme", stringValue: themeId, numberValue: nil, boolValue: nil
        ))
      }, for: .touchUpInside)

      let lbl = UILabel()
      lbl.text = item.label
      lbl.font = UIFont.systemFont(ofSize: 10, weight: isSelected ? .semibold : .medium)
      lbl.textColor = isSelected ? accentColor : .secondaryLabel
      lbl.textAlignment = .center
      lbl.numberOfLines = 2
      lbl.lineBreakMode = .byTruncatingTail
      lbl.adjustsFontSizeToFitWidth = true
      lbl.minimumScaleFactor = 0.72

      col.addArrangedSubview(swatchBtn)
      col.addArrangedSubview(lbl)
      themeSwatchesStack.addArrangedSubview(col)
    }
  }
}

// MARK: - Native Floating Liquid Glass AI Panel Header

private final class ReaderAiHeaderHostView: UIView {
  weak var leadingGlass: UIView?
  weak var trailingGlass: UIView?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard bounds.contains(point) else { return nil }
    if let hit = super.hitTest(point, with: event) {
      if let leading = leadingGlass, !leading.isHidden, hit.isDescendant(of: leading) {
        return hit
      }
      if let trailing = trailingGlass, !trailing.isHidden, hit.isDescendant(of: trailing) {
        return hit
      }
    }
    return nil
  }
}

// MARK: - NativeReaderPanelsModule

@objc(NativeReaderPanelsModule)
public final class NativeReaderPanelsModule: NSObject, ChromeOverlayModule, UISheetPresentationControllerDelegate {
  public let moduleName: String = "NativeReaderPanelsModule"

  private static let sheetMessageName = "lanternReaderSheet"
  private static let aiHeaderBtnSize: CGFloat = 38.0
  private static let aiHeaderSpacing: CGFloat = 6.0

  private weak var coordinator: NativeChromeCoordinator?
  private var scriptProxy: ReaderSheetScriptProxy?

  // Presented native sheets
  private var tocVC: NativeReaderTocSheetVC?
  private var typographyVC: NativeReaderTypographySheetVC?
  private var tocOpenDesired: Bool = false
  private var typographyOpenDesired: Bool = false

  // Floating native Liquid Glass AI panel header
  private var aiHeaderHost: ReaderAiHeaderHostView?
  private var aiTitleGlass: UIVisualEffectView?
  private var aiTitleButton: UIButton?
  private var aiTrailingGlass: UIVisualEffectView?
  private var aiTrailingStack: UIStackView?
  private var aiNewChatButton: UIButton?
  private var aiMoreButton: UIButton?
  private var aiCloseButton: UIButton?
  private var aiHeaderOpenDesired: Bool = false
  private var aiHeaderArgs: SyncReaderAiHeaderArgs?
  private var aiLastFrame: CGRect = .zero
  private var aiFrameVisible: Bool = false

  public required override init() {
    super.init()
  }

  // MARK: - ChromeOverlayModule

  public func attach(to coordinator: NativeChromeCoordinator) {
    runOnMainActor {
      self.attachOnMain(to: coordinator)
    }
  }

  public func chromeModeDidChange(_ mode: String, animated: Bool) {
    runOnMainActor {
      if mode != "reader" {
        self.dismissAllPanels(animated: false)
      }
    }
  }

  public func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    runOnMainActor {
      self.refreshAppearance()
    }
  }

  // MARK: - Command Entrypoints

  @MainActor
  fileprivate func applyTocSheet(_ args: SyncReaderTocSheetArgs) {
    guard let coordinator = coordinator else { return }
    guard coordinator.isReaderMode else {
      dismissTocSheet(animated: false)
      return
    }
    tocOpenDesired = args.open
    if args.open {
      presentOrUpdateTocSheet(args)
    } else {
      dismissTocSheet(animated: true)
    }
  }

  @MainActor
  fileprivate func applyTypographySheet(_ args: SyncReaderTypographySheetArgs) {
    guard let coordinator = coordinator else { return }
    guard coordinator.isReaderMode else {
      dismissTypographySheet(animated: false)
      return
    }
    typographyOpenDesired = args.open
    if args.open {
      presentOrUpdateTypographySheet(args)
    } else {
      dismissTypographySheet(animated: true)
    }
  }

  @MainActor
  fileprivate func applyAiHeader(_ args: SyncReaderAiHeaderArgs) {
    guard let coordinator = coordinator else { return }
    aiHeaderArgs = args
    guard coordinator.isReaderMode else {
      aiHeaderOpenDesired = false
      aiFrameVisible = false
      updateAiHeaderVisibility()
      return
    }
    aiHeaderOpenDesired = args.open
    if !args.open {
      aiFrameVisible = false
    }
    updateAiHeaderContent(args)
    updateAiHeaderVisibility()
  }

  // MARK: - 120 Hz WKScriptMessageHandler Frame Sync

  @MainActor
  fileprivate func handleSheetFrameMessage(_ body: Any) {
    guard let dict = body as? [String: Any],
      let id = dict["id"] as? String,
      id == "ai"
    else { return }

    let visible = (dict["visible"] as? Bool) ?? false
    aiFrameVisible = visible
    if let x = (dict["x"] as? NSNumber)?.doubleValue,
      let y = (dict["y"] as? NSNumber)?.doubleValue,
      let w = (dict["width"] as? NSNumber)?.doubleValue,
      let h = (dict["height"] as? NSNumber)?.doubleValue,
      w > 20, h > 20
    {
      aiLastFrame = CGRect(x: x, y: y, width: w, height: h)
    }
    if let alphaNum = dict["alpha"] as? NSNumber {
      aiHeaderHost?.alpha = CGFloat(max(0.0, min(1.0, alphaNum.doubleValue)))
    } else {
      aiHeaderHost?.alpha = visible ? 1.0 : 0.0
    }
    updateAiHeaderVisibility()
    layoutAiHeader()
  }

  // MARK: - Main-Actor Setup

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator

    if let webview = coordinator.webview {
      let proxy = ReaderSheetScriptProxy(target: self)
      webview.configuration.userContentController.removeScriptMessageHandler(forName: Self.sheetMessageName)
      webview.configuration.userContentController.add(proxy, name: Self.sheetMessageName)
      scriptProxy = proxy
    }

    setupAiHeaderHierarchy(in: coordinator)

    coordinator.readerSheetHeaderActiveProvider = { [weak self] in
      guard let self = self else { return false }
      return self.aiHeaderOpenDesired && self.aiFrameVisible
    }
    coordinator.readerSheetVisibleProvider = { [weak self] in
      guard let self = self else { return false }
      let tocPresented = self.tocVC?.presentingViewController != nil
      let typoPresented = self.typographyVC?.presentingViewController != nil
      let aiVisible = self.aiHeaderOpenDesired && self.aiFrameVisible
      return tocPresented || typoPresented || aiVisible
    }
  }

  @MainActor
  private func setupAiHeaderHierarchy(in coordinator: NativeChromeCoordinator) {
    let host = ReaderAiHeaderHostView(frame: .zero)
    host.isHidden = true
    host.accessibilityIdentifier = "lantern.reader.aiHeader"

    let titleGlass = GlassSurface.makeContainerView(spacing: Self.aiHeaderSpacing)
    var titleCfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator.accentColor)
    titleCfg.cornerStyle = .capsule
    titleCfg.image = LanternGlyphs.aiMarkImage(pointSize: 17, strokeWeight: 1.55)
    titleCfg.imagePlacement = .leading
    titleCfg.imagePadding = 6
    titleCfg.titleLineBreakMode = .byTruncatingTail
    titleCfg.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 12)
    titleCfg.baseForegroundColor = coordinator.textPrimaryColor

    let titleBtn = UIButton(configuration: titleCfg, primaryAction: nil)
    titleBtn.translatesAutoresizingMaskIntoConstraints = false
    titleBtn.showsMenuAsPrimaryAction = true
    titleBtn.accessibilityIdentifier = "lantern.reader.ai.chatPicker"
    titleGlass.contentView.addSubview(titleBtn)
    NSLayoutConstraint.activate([
      titleBtn.leadingAnchor.constraint(equalTo: titleGlass.contentView.leadingAnchor),
      titleBtn.trailingAnchor.constraint(equalTo: titleGlass.contentView.trailingAnchor),
      titleBtn.topAnchor.constraint(equalTo: titleGlass.contentView.topAnchor),
      titleBtn.bottomAnchor.constraint(equalTo: titleGlass.contentView.bottomAnchor),
    ])

    let trailingGlass = GlassSurface.makeContainerView(spacing: Self.aiHeaderSpacing)
    let stack = UIStackView()
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = Self.aiHeaderSpacing

    let newChatBtn = makeAiCircleButton(
      symbol: "plus",
      accessibilityId: "lantern.reader.ai.newChat",
      accessibilityLabel: "New chat",
      tint: coordinator.textPrimaryColor,
      accent: coordinator.accentColor
    ) { [weak self] in
      self?.emitAiHeaderAction(kind: "newChat")
    }

    let moreBtn = makeAiCircleButton(
      symbol: "ellipsis",
      accessibilityId: "lantern.reader.ai.more",
      accessibilityLabel: "More",
      tint: coordinator.textPrimaryColor,
      accent: coordinator.accentColor,
      onTap: nil
    )
    moreBtn.showsMenuAsPrimaryAction = true

    let closeBtn = makeAiCircleButton(
      symbol: "xmark",
      accessibilityId: "lantern.reader.ai.close",
      accessibilityLabel: "Close",
      tint: coordinator.textPrimaryColor,
      accent: coordinator.accentColor
    ) { [weak self] in
      self?.emitAiHeaderAction(kind: "close")
    }

    stack.addArrangedSubview(newChatBtn)
    stack.addArrangedSubview(moreBtn)
    stack.addArrangedSubview(closeBtn)
    trailingGlass.contentView.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: trailingGlass.contentView.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: trailingGlass.contentView.trailingAnchor),
      stack.topAnchor.constraint(equalTo: trailingGlass.contentView.topAnchor),
      stack.bottomAnchor.constraint(equalTo: trailingGlass.contentView.bottomAnchor),
    ])

    host.addSubview(titleGlass)
    host.addSubview(trailingGlass)
    host.leadingGlass = titleGlass
    host.trailingGlass = trailingGlass
    coordinator.readerChromeContainer.addSubview(host)

    aiHeaderHost = host
    aiTitleGlass = titleGlass
    aiTitleButton = titleBtn
    aiTrailingGlass = trailingGlass
    aiTrailingStack = stack
    aiNewChatButton = newChatBtn
    aiMoreButton = moreBtn
    aiCloseButton = closeBtn
  }

  @MainActor
  private func makeAiCircleButton(
    symbol: String,
    accessibilityId: String,
    accessibilityLabel: String,
    tint: UIColor,
    accent: UIColor,
    onTap: (() -> Void)?
  ) -> UIButton {
    var cfg = GlassSurface.buttonConfiguration(prominent: false, accentColor: accent)
    cfg.cornerStyle = .capsule
    cfg.contentInsets = .zero
    cfg.image = UIImage(
      systemName: symbol,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    )
    cfg.baseForegroundColor = tint
    let btn: UIButton
    if let onTap = onTap {
      btn = UIButton(configuration: cfg, primaryAction: UIAction { _ in
        let gen = UIImpactFeedbackGenerator(style: .light)
        gen.impactOccurred()
        onTap()
      })
    } else {
      btn = UIButton(configuration: cfg, primaryAction: nil)
    }
    btn.translatesAutoresizingMaskIntoConstraints = false
    btn.accessibilityIdentifier = accessibilityId
    btn.accessibilityLabel = accessibilityLabel
    NSLayoutConstraint.activate([
      btn.widthAnchor.constraint(equalToConstant: Self.aiHeaderBtnSize),
      btn.heightAnchor.constraint(equalToConstant: Self.aiHeaderBtnSize),
    ])
    return btn
  }

  // MARK: - Sheet Presentation Lifecycle

  @MainActor
  private func presentOrUpdateTocSheet(_ args: SyncReaderTocSheetArgs) {
    guard let coordinator = coordinator, let rootVC = coordinator.rootViewController else { return }
    let vc: NativeReaderTocSheetVC
    if let existing = tocVC {
      vc = existing
    } else {
      let created = NativeReaderTocSheetVC()
      created.onNavigate = { [weak self] page in
        self?.emitTocAction(kind: "navigate", page: page)
        self?.tocOpenDesired = false
        self?.dismissTocSheet(animated: true)
      }
      created.onToggleExpand = { [weak self] page in
        self?.emitTocAction(kind: "toggleExpand", page: page)
      }
      created.onCloseTapped = { [weak self] in
        self?.tocOpenDesired = false
        self?.dismissTocSheet(animated: true)
        self?.emitTocAction(kind: "dismiss", page: nil)
      }
      tocVC = created
      vc = created
    }

    vc.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
    vc.apply(args)

    if vc.presentingViewController == nil {
      vc.resetScrollFlag()
      configureNativeSheetPresentation(for: vc, undimmedMedium: false, delegate: self)
      presentSafely(vc, from: rootVC)
      coordinator.refreshReaderChromeVisibility(animated: false)
    }
  }

  @MainActor
  private func dismissTocSheet(animated: Bool) {
    guard let vc = tocVC, vc.presentingViewController != nil else { return }
    vc.dismiss(animated: animated) { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator?.refreshReaderChromeVisibility(animated: false)
      }
    }
  }

  @MainActor
  private func presentOrUpdateTypographySheet(_ args: SyncReaderTypographySheetArgs) {
    guard let coordinator = coordinator, let rootVC = coordinator.rootViewController else { return }
    let vc: NativeReaderTypographySheetVC
    if let existing = typographyVC {
      vc = existing
    } else {
      let created = NativeReaderTypographySheetVC()
      created.onAction = { [weak self] ev in
        self?.emitSettingsAction(ev)
      }
      created.onCloseTapped = { [weak self] in
        self?.typographyOpenDesired = false
        self?.dismissTypographySheet(animated: true)
        self?.emitSettingsAction(ReaderSettingsActionEvent(
          kind: "dismiss", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
        ))
      }
      typographyVC = created
      vc = created
    }

    vc.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
    vc.apply(args)

    if vc.presentingViewController == nil {
      configureNativeSheetPresentation(for: vc, undimmedMedium: true, delegate: self)
      presentSafely(vc, from: rootVC)
      coordinator.refreshReaderChromeVisibility(animated: false)
    }
  }

  @MainActor
  private func dismissTypographySheet(animated: Bool) {
    guard let vc = typographyVC, vc.presentingViewController != nil else { return }
    vc.dismiss(animated: animated) { [weak self] in
      MainActor.assumeIsolated {
        self?.coordinator?.refreshReaderChromeVisibility(animated: false)
      }
    }
  }

  @MainActor
  private func presentSafely(_ vc: UIViewController, from rootVC: UIViewController) {
    if let presented = rootVC.presentedViewController, presented !== vc {
      presented.dismiss(animated: false) {
        rootVC.present(vc, animated: !UIAccessibility.isReduceMotionEnabled)
      }
    } else if rootVC.presentedViewController == nil {
      rootVC.present(vc, animated: !UIAccessibility.isReduceMotionEnabled)
    }
  }

  @MainActor
  private func dismissAllPanels(animated: Bool) {
    tocOpenDesired = false
    typographyOpenDesired = false
    aiHeaderOpenDesired = false
    aiFrameVisible = false
    dismissTocSheet(animated: animated)
    dismissTypographySheet(animated: animated)
    updateAiHeaderVisibility()
  }

  // MARK: - UISheetPresentationControllerDelegate

  public func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    runOnMainActor {
      let dismissed = presentationController.presentedViewController
      if dismissed === self.tocVC {
        self.tocOpenDesired = false
        self.emitTocAction(kind: "dismiss", page: nil)
      } else if dismissed === self.typographyVC {
        self.typographyOpenDesired = false
        self.emitSettingsAction(ReaderSettingsActionEvent(
          kind: "dismiss", key: nil, stringValue: nil, numberValue: nil, boolValue: nil
        ))
      }
      self.coordinator?.refreshReaderChromeVisibility(animated: false)
    }
  }

  // MARK: - AI Header Content & Layout

  @MainActor
  private func updateAiHeaderContent(_ args: SyncReaderAiHeaderArgs) {
    guard let coordinator = coordinator else { return }
    let displayTitle = (args.titling ?? false)
      ? (args.titlingLabel ?? "Naming...")
      : (args.title ?? "New Chat")

    if let titleBtn = aiTitleButton {
      var cfg = titleBtn.configuration ?? GlassSurface.buttonConfiguration(prominent: false, accentColor: coordinator.accentColor)
      cfg.attributedTitle = AttributedString(
        displayTitle,
        attributes: AttributeContainer([
          .font: UIFont.systemFont(ofSize: 14.5, weight: .semibold),
          .foregroundColor: (args.titling ?? false) ? UIColor.secondaryLabel : coordinator.textPrimaryColor,
        ])
      )
      cfg.baseForegroundColor = coordinator.textPrimaryColor
      titleBtn.configuration = cfg
      titleBtn.accessibilityLabel = displayTitle

      // Build native chat picker UIMenu
      let chats = args.chats ?? []
      var menuElements: [UIMenuElement] = []
      if chats.isEmpty {
        menuElements.append(UIAction(
          title: args.noChatsLabel ?? "No conversations",
          attributes: [.disabled]
        ) { _ in })
      } else {
        for chat in chats {
          let chatId = chat.id
          let selectAction = UIAction(
            title: chat.title,
            subtitle: (chat.subtitle?.isEmpty ?? true) ? nil : chat.subtitle,
            state: (chat.active ?? false) ? .on : .off
          ) { [weak self] _ in
            self?.emitAiHeaderAction(kind: "selectChat", chatId: chatId)
          }
          menuElements.append(selectAction)
        }
        let deleteActions = chats.map { chat -> UIAction in
          let chatId = chat.id
          return UIAction(
            title: chat.title,
            image: UIImage(systemName: "trash"),
            attributes: [.destructive]
          ) { [weak self] _ in
            self?.emitAiHeaderAction(kind: "deleteChat", chatId: chatId)
          }
        }
        let deleteMenu = UIMenu(
          title: args.deleteChatLabel ?? "Delete",
          image: UIImage(systemName: "trash"),
          options: [.destructive],
          children: deleteActions
        )
        menuElements.append(deleteMenu)
      }
      titleBtn.menu = UIMenu(children: menuElements)
    }

    if let newLabel = args.newChatLabel, !newLabel.isEmpty {
      aiNewChatButton?.accessibilityLabel = newLabel
    }
    if let moreLabel = args.moreLabel, !moreLabel.isEmpty {
      aiMoreButton?.accessibilityLabel = moreLabel
    }
    if let closeLabel = args.closeLabel, !closeLabel.isEmpty {
      aiCloseButton?.accessibilityLabel = closeLabel
    }
    aiCloseButton?.isHidden = !(args.showCloseButton ?? true)

    // Build native "…" UIMenu (Scope radio + Spoiler Guard + Overview + Index + Rename)
    if let moreBtn = aiMoreButton {
      var groups: [UIMenuElement] = []
      let scopeOptions = args.scopeOptions ?? []
      if !scopeOptions.isEmpty {
        let curScope = args.scope ?? "auto"
        let scopeActions = scopeOptions.map { opt in
          UIAction(
            title: opt.label,
            state: opt.value == curScope ? .on : .off
          ) { [weak self] _ in
            self?.emitAiHeaderAction(kind: "setScope", value: opt.value)
          }
        }
        groups.append(UIMenu(
          title: args.scopeLabel ?? "Scope",
          options: .displayInline,
          children: scopeActions
        ))
      }

      var toolActions: [UIMenuElement] = []
      if let spoilerLabel = args.spoilerGuardLabel, !spoilerLabel.isEmpty {
        let enabled = args.spoilerGuardEnabled ?? false
        toolActions.append(UIAction(
          title: spoilerLabel,
          image: UIImage(systemName: enabled ? "eye.slash.fill" : "eye.slash"),
          state: enabled ? .on : .off
        ) { [weak self] _ in
          self?.emitAiHeaderAction(kind: "toggleSpoilerGuard")
        })
      }
      if args.canPrepareOverview ?? false, let prepLabel = args.prepareOverviewLabel, !prepLabel.isEmpty {
        var attrs: UIMenuElement.Attributes = []
        if args.prepareOverviewDisabled ?? false {
          attrs.insert(.disabled)
        }
        toolActions.append(UIAction(
          title: prepLabel,
          image: UIImage(systemName: "book.pages"),
          attributes: attrs
        ) { [weak self] _ in
          self?.emitAiHeaderAction(kind: "prepareOverview")
        })
      }
      if args.canOpenIndex ?? false, let idxLabel = args.indexManagerLabel, !idxLabel.isEmpty {
        toolActions.append(UIAction(
          title: idxLabel,
          image: UIImage(systemName: "cylinder.split.1x2")
        ) { [weak self] _ in
          self?.emitAiHeaderAction(kind: "openIndex")
        })
      }
      if args.canRename ?? false, let renameLabel = args.renameLabel, !renameLabel.isEmpty {
        toolActions.append(UIAction(
          title: renameLabel,
          image: UIImage(systemName: "pencil")
        ) { [weak self] _ in
          self?.presentRenameChatAlert()
        })
      }
      if !toolActions.isEmpty {
        groups.append(UIMenu(options: .displayInline, children: toolActions))
      }
      moreBtn.menu = UIMenu(children: groups)
    }

    layoutAiHeader()
  }

  @MainActor
  private func presentRenameChatAlert() {
    guard let rootVC = coordinator?.rootViewController, let args = aiHeaderArgs else { return }
    let alert = UIAlertController(
      title: args.renameLabel ?? "Rename",
      message: nil,
      preferredStyle: .alert
    )
    alert.addTextField { field in
      field.text = args.title
      field.clearButtonMode = .whileEditing
      field.returnKeyType = .done
    }
    alert.addAction(UIAlertAction(title: args.cancelLabel ?? "Cancel", style: .cancel))
    alert.addAction(UIAlertAction(
      title: args.renameConfirmLabel ?? "Save",
      style: .default
    ) { [weak self] _ in
      let next = alert.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      if !next.isEmpty {
        self?.emitAiHeaderAction(kind: "renameChat", value: next)
      }
    })
    presentSafely(alert, from: rootVC)
  }

  @MainActor
  private func updateAiHeaderVisibility() {
    guard let coordinator = coordinator, let host = aiHeaderHost else { return }
    let shouldShow = coordinator.isReaderMode && aiHeaderOpenDesired && aiFrameVisible && aiLastFrame.width > 20
    host.isHidden = !shouldShow
    if shouldShow {
      if host.alpha < 0.01 {
        host.alpha = 1.0
      }
      layoutAiHeader()
      coordinator.readerChromeContainer.bringSubviewToFront(host)
    }
    coordinator.refreshReaderChromeVisibility(animated: false)
  }

  @MainActor
  private func layoutAiHeader() {
    guard let coordinator = coordinator,
      let host = aiHeaderHost,
      let titleGlass = aiTitleGlass,
      let trailingGlass = aiTrailingGlass,
      let trailingStack = aiTrailingStack
    else { return }
    guard aiLastFrame.width > 20, aiLastFrame.height > 20 else { return }

    let containerFrame: CGRect
    if let webview = coordinator.webview {
      containerFrame = webview.convert(aiLastFrame, to: coordinator.readerChromeContainer)
    } else {
      containerFrame = aiLastFrame
    }
    host.frame = containerFrame
    let padX: CGFloat = 12.0
    let y = round((containerFrame.height - Self.aiHeaderBtnSize) * 0.5)
    let visibleTrailingCount = trailingStack.arrangedSubviews.filter { !$0.isHidden }.count
    let trailingWidth = visibleTrailingCount > 0
      ? CGFloat(visibleTrailingCount) * Self.aiHeaderBtnSize + CGFloat(max(0, visibleTrailingCount - 1)) * Self.aiHeaderSpacing
      : 0

    trailingGlass.frame = CGRect(
      x: max(padX, containerFrame.width - padX - trailingWidth),
      y: y,
      width: trailingWidth,
      height: Self.aiHeaderBtnSize
    )
    trailingGlass.isHidden = visibleTrailingCount == 0

    let maxTitleWidth = max(60.0, trailingGlass.frame.minX - padX - 8.0)
    let fitTitle = aiTitleButton?.sizeThatFits(CGSize(width: maxTitleWidth, height: Self.aiHeaderBtnSize)).width ?? maxTitleWidth
    let titleWidth = min(maxTitleWidth, max(110.0, ceil(fitTitle)))
    titleGlass.frame = CGRect(
      x: padX,
      y: y,
      width: titleWidth,
      height: Self.aiHeaderBtnSize
    )
  }

  @MainActor
  private func refreshAppearance() {
    guard let coordinator = coordinator else { return }
    tocVC?.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
    typographyVC?.applyTheme(
      scheme: coordinator.themeScheme,
      accent: coordinator.accentColor,
      surface: coordinator.surfaceColor,
      primary: coordinator.textPrimaryColor
    )
    if let titleGlass = aiTitleGlass {
      GlassSurface.applyContainerEffect(to: titleGlass, spacing: Self.aiHeaderSpacing, surfaceColor: coordinator.surfaceColor)
    }
    if let trailingGlass = aiTrailingGlass {
      GlassSurface.applyContainerEffect(to: trailingGlass, spacing: Self.aiHeaderSpacing, surfaceColor: coordinator.surfaceColor)
    }
    for btn in [aiNewChatButton, aiMoreButton, aiCloseButton] {
      if var cfg = btn?.configuration {
        cfg.baseForegroundColor = coordinator.textPrimaryColor
        btn?.configuration = cfg
      }
    }
    if let args = aiHeaderArgs {
      updateAiHeaderContent(args)
    }
  }

  // MARK: - Event Emission

  @MainActor
  private func emitTocAction(kind: String, page: Int?) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("readerTocAction", data: ReaderTocActionEvent(kind: kind, page: page))
    } catch {}
  }

  @MainActor
  private func emitSettingsAction(_ event: ReaderSettingsActionEvent) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger("readerSettingsAction", data: event)
    } catch {}
  }

  @MainActor
  private func emitAiHeaderAction(kind: String, chatId: String? = nil, value: String? = nil) {
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger(
        "readerAiHeaderAction",
        data: ReaderAiHeaderActionEvent(kind: kind, chatId: chatId, value: value)
      )
    } catch {}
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

// MARK: - LanternIOSPlugin Reader Panels Command Extensions

extension LanternIOSPlugin {
  @objc public func syncReaderTocSheet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncReaderTocSheetArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        if let module = self?.coordinator.module(named: "NativeReaderPanelsModule")
          as? NativeReaderPanelsModule
        {
          module.applyTocSheet(args)
        }
        invoke.resolve()
      }
    }
  }

  @objc public func syncReaderTypographySheet(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncReaderTypographySheetArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        if let module = self?.coordinator.module(named: "NativeReaderPanelsModule")
          as? NativeReaderPanelsModule
        {
          module.applyTypographySheet(args)
        }
        invoke.resolve()
      }
    }
  }

  @objc public func syncReaderAiHeader(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncReaderAiHeaderArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        if let module = self?.coordinator.module(named: "NativeReaderPanelsModule")
          as? NativeReaderPanelsModule
        {
          module.applyAiHeader(args)
        }
        invoke.resolve()
      }
    }
  }
}
