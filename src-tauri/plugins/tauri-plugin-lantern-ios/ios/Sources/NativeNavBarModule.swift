// Native iOS Liquid Glass top navigation bar with iOS 26
// `UIScrollEdgeElementContainerInteraction` scroll-edge fusion, large-title
// collapse transition, grouped glass circle buttons, and native `UIMenu` items.
//
// Zero-file-conflict N4 module discovered dynamically by
// `NativeChromeCoordinator` via `NSClassFromString("NativeNavBarModule")`.
// Mounts inside `coordinator.navBarContainer` so it shares the 120 Hz
// `drawer` and `edgeBack` fade tracks automatically without extra IPC.
//
// Native navigation-bar / WKWebView coordination inspired by `FolioReaderKit`
// (https://github.com/FolioReader/FolioReaderKit, BSD-3-Clause) and
// `readium/swift-toolkit` (https://github.com/readium/swift-toolkit, BSD-3-Clause).

import QuartzCore
import Tauri
import UIKit
import WebKit

struct NavMenuNodeArgs: Decodable, Equatable {
  let id: String
  let title: String
  let subtitle: String?
  let sfSymbol: String?
  let destructive: Bool?
  let checked: Bool?
  let disabled: Bool?
  let inline: Bool?
  let children: [NavMenuNodeArgs]?
}

struct NavItemArgs: Decodable, Equatable {
  let id: String
  let title: String?
  let sfSymbol: String?
  let badgeDot: Bool?
  let disabled: Bool?
  let prominent: Bool?
  let menu: [NavMenuNodeArgs]?
  let accessibilityLabel: String?
}

struct SyncNavBarArgs: Decodable, Equatable {
  let visible: Bool
  let collapsed: Bool
  let title: String
  let subtitle: String?
  let leading: [NavItemArgs]?
  let trailing: [NavItemArgs]?
}

private struct NavActionEvent: Encodable {
  let actionId: String
  let menuItemId: String?
}

/// Top overlay bar view that passes empty-area taps through to `WKWebView`
/// when uncollapsed, and intercepts hits across the bar strip when collapsed.
private final class NavBarHostView: UIView {
  var interceptsBarBackground: Bool = false
  var onLayoutChanged: (() -> Void)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    onLayoutChanged?()
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01, isUserInteractionEnabled else { return nil }
    guard bounds.contains(point) else { return nil }
    let hit = super.hitTest(point, with: event)
    if let hit = hit, isInteractiveDescendant(hit) {
      return hit
    }
    return interceptsBarBackground ? self : nil
  }

  private func isInteractiveDescendant(_ view: UIView) -> Bool {
    var cursor: UIView? = view
    while let node = cursor, node !== self {
      if node is UIControl {
        return true
      }
      cursor = node.superview
    }
    return false
  }
}

/// Soft vertical paper-fade backdrop used behind the collapsed title on Tier A
/// (Liquid Glass) so inner `overflow-auto` web scrollers dissolve smoothly
/// beneath the status bar and compact title without a harsh opaque band.
private final class SoftEdgeFadeBackdropView: UIView {
  private let gradientLayer = CAGradientLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    gradientLayer.startPoint = CGPoint(x: 0.5, y: 0.0)
    gradientLayer.endPoint = CGPoint(x: 0.5, y: 1.0)
    gradientLayer.locations = [0.0, 0.72, 1.0]
    layer.addSublayer(gradientLayer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.frame = bounds
    CATransaction.commit()
  }

  func updateTint(_ surfaceColor: UIColor) {
    let top = surfaceColor.withAlphaComponent(0.85).cgColor
    let mid = surfaceColor.withAlphaComponent(0.58).cgColor
    let bottom = surfaceColor.withAlphaComponent(0.0).cgColor
    gradientLayer.colors = [top, mid, bottom]
  }
}

@objc(NativeNavBarModule)
public final class NativeNavBarModule: NSObject, ChromeOverlayModule {
  public let moduleName: String = "NativeNavBarModule"

  private static let barRowHeight: CGFloat = 44.0
  private static let topRowVerticalPadding: CGFloat = 4.0
  private static let buttonSize: CGFloat = 44.0
  private static let buttonSpacing: CGFloat = 8.0
  private static let edgeFadeOverflow: CGFloat = 14.0
  private static let syncSpinAnimationKey = "lantern.nav.sync.spin"

  private weak var coordinator: NativeChromeCoordinator?

  private var barHostView: NavBarHostView?
  private var collapsedBackdropView: UIView?
  private var tierAFadeView: SoftEdgeFadeBackdropView?
  private var legacyBlurView: UIVisualEffectView?
  private var legacyHairlineView: UIView?

  private var rowView: UIView?
  private var leadingGlassView: UIVisualEffectView?
  private var trailingGlassView: UIVisualEffectView?
  private var leadingStack: UIStackView?
  private var trailingStack: UIStackView?
  private var titleLabel: UILabel?

  private var currentArgs: SyncNavBarArgs?
  private var renderedLeading: [NavItemArgs] = []
  private var renderedTrailing: [NavItemArgs] = []
  private var isCollapsedApplied: Bool = false

  // Stored type-erased to keep deployment target at iOS 15.0.
  private var scrollEdgeInteraction: AnyObject?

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
      self.handleChromeModeChange(mode, animated: animated)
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
      // Each button holds the ink colour it was built with.
      self.rebuildAllItems()
    }
  }

  public func overlaySuppressionDidChange(
    top: Bool,
    bottom: Bool,
    tabs: Bool,
    reason: String?
  ) {
    runOnMainActor {
      self.updateScrollEdgeEffectState()
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func sizeClassDidChange(_ sizeClass: String) {
    runOnMainActor {
      self.applyEffectiveVisibility(animated: false)
      self.layoutBarIfNeeded()
      self.coordinator?.safeAreaBridge.publishMetrics()
    }
  }

  public func reduceTransparencyDidChange(_ reduced: Bool) {
    runOnMainActor {
      self.refreshAppearance()
      self.rebuildAllItems()
    }
  }

  // MARK: - Command Application

  @MainActor
  func apply(_ args: SyncNavBarArgs) {
    let previous = currentArgs
    currentArgs = args

    let leadingItems = args.leading ?? []
    let trailingItems = args.trailing ?? []

    if leadingItems != renderedLeading {
      renderedLeading = leadingItems
      rebuildItems(leadingItems, in: leadingStack)
    }
    if trailingItems != renderedTrailing {
      renderedTrailing = trailingItems
      rebuildItems(trailingItems, in: trailingStack)
    }

    updateTitleText(title: args.title, subtitle: args.subtitle)

    let collapsedChanged = (previous?.collapsed ?? isCollapsedApplied) != args.collapsed
    let wasVisible = previous?.visible ?? false
    applyCollapsedState(args.collapsed, animated: collapsedChanged && wasVisible && args.visible)
    applyEffectiveVisibility(animated: false)
    layoutBarIfNeeded()
    coordinator?.safeAreaBridge.publishMetrics()
  }

  // MARK: - Main-Actor Setup & Layout

  @MainActor
  private func attachOnMain(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator

    let container = coordinator.navBarContainer
    let host = NavBarHostView(frame: .zero)
    host.isHidden = true
    host.accessibilityIdentifier = "lantern.nav.bar"
    host.onLayoutChanged = { [weak self] in
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    // Collapsed backdrop (Tier A soft edge fade; Tier B blur; Tier C opaque paper).
    let backdrop = UIView(frame: .zero)
    backdrop.isUserInteractionEnabled = false
    backdrop.alpha = 0

    let fade = SoftEdgeFadeBackdropView(frame: .zero)
    backdrop.addSubview(fade)

    let blur = GlassSurface.makeEffectView(
      style: .regular,
      interactive: false,
      cornerRadius: 0,
      surfaceColor: coordinator.surfaceColor
    )
    blur.isUserInteractionEnabled = false
    backdrop.addSubview(blur)

    let hairline = UIView(frame: .zero)
    hairline.isUserInteractionEnabled = false
    hairline.backgroundColor = .separator
    backdrop.addSubview(hairline)

    host.addSubview(backdrop)

    // Interactive navigation row positioned directly beneath the status bar / notch.
    let row = UIView(frame: .zero)
    row.backgroundColor = .clear
    host.addSubview(row)

    let leadingGlass = GlassSurface.makeContainerView(spacing: Self.buttonSpacing)
    let trailingGlass = GlassSurface.makeContainerView(spacing: Self.buttonSpacing)

    let leadingStack = UIStackView()
    leadingStack.axis = .horizontal
    leadingStack.alignment = .center
    leadingStack.spacing = Self.buttonSpacing
    leadingStack.translatesAutoresizingMaskIntoConstraints = false
    leadingGlass.contentView.addSubview(leadingStack)
    NSLayoutConstraint.activate([
      leadingStack.topAnchor.constraint(equalTo: leadingGlass.contentView.topAnchor),
      leadingStack.bottomAnchor.constraint(equalTo: leadingGlass.contentView.bottomAnchor),
      leadingStack.leadingAnchor.constraint(equalTo: leadingGlass.contentView.leadingAnchor),
      leadingStack.trailingAnchor.constraint(equalTo: leadingGlass.contentView.trailingAnchor),
    ])

    let trailingStack = UIStackView()
    trailingStack.axis = .horizontal
    trailingStack.alignment = .center
    trailingStack.spacing = Self.buttonSpacing
    trailingStack.translatesAutoresizingMaskIntoConstraints = false
    trailingGlass.contentView.addSubview(trailingStack)
    NSLayoutConstraint.activate([
      trailingStack.topAnchor.constraint(equalTo: trailingGlass.contentView.topAnchor),
      trailingStack.bottomAnchor.constraint(equalTo: trailingGlass.contentView.bottomAnchor),
      trailingStack.leadingAnchor.constraint(equalTo: trailingGlass.contentView.leadingAnchor),
      trailingStack.trailingAnchor.constraint(equalTo: trailingGlass.contentView.trailingAnchor),
    ])

    let titleLabel = UILabel()
    titleLabel.textAlignment = .center
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.alpha = 0
    titleLabel.isUserInteractionEnabled = false
    titleLabel.accessibilityIdentifier = "lantern.nav.title"
    titleLabel.accessibilityTraits = .header

    row.addSubview(titleLabel)
    row.addSubview(leadingGlass)
    row.addSubview(trailingGlass)

    container.addSubview(host)

    self.barHostView = host
    self.collapsedBackdropView = backdrop
    self.tierAFadeView = fade
    self.legacyBlurView = blur
    self.legacyHairlineView = hairline
    self.rowView = row
    self.leadingGlassView = leadingGlass
    self.trailingGlassView = trailingGlass
    self.leadingStack = leadingStack
    self.trailingStack = trailingStack
    self.titleLabel = titleLabel

    container.onLayoutMetricsChanged = { [weak self] in
      self?.layoutBarIfNeeded()
      self?.coordinator?.safeAreaBridge.publishMetrics()
    }

    installScrollEdgeInteraction(on: host, webview: coordinator.webview)

    coordinator.navBarClearanceProvider = { [weak self] rootView in
      self?.measuredClearance(in: rootView) ?? 0
    }
    coordinator.navBarSnapshotProvider = { [weak self] rootView in
      self?.barSnapshot(in: rootView) ?? .hidden
    }

    refreshAppearance()
    layoutBarIfNeeded()
  }

  @MainActor
  private func installScrollEdgeInteraction(on host: UIView, webview: WKWebView?) {
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let interaction = UIScrollEdgeElementContainerInteraction()
        interaction.edge = .top
        interaction.scrollView = webview?.scrollView
        host.addInteraction(interaction)
        self.scrollEdgeInteraction = interaction
      }
    #endif
  }

  @MainActor
  private func updateScrollEdgeEffectState() {
    guard let coordinator = coordinator else { return }
    let active = isEffectivelyVisible && !coordinator.suppressedTop && !coordinator.isReaderMode
    #if compiler(>=6.2)
      if #available(iOS 26.0, *) {
        let scrollView = coordinator.webview?.scrollView
        if let interaction = scrollEdgeInteraction as? UIScrollEdgeElementContainerInteraction {
          interaction.scrollView = active ? scrollView : nil
        }
        if let scrollView = scrollView {
          if coordinator.isReaderMode || !active {
            scrollView.topEdgeEffect.isHidden = true
          } else {
            scrollView.topEdgeEffect.style = .soft
            scrollView.topEdgeEffect.isHidden = !isCollapsedApplied
          }
        }
      }
    #endif
  }

  @MainActor
  private func handleChromeModeChange(_ mode: String, animated: Bool) {
    guard let coordinator = coordinator else { return }
    if mode == "reader" {
      barHostView?.isHidden = true
      updateScrollEdgeEffectState()
      return
    }
    // Reset any leftover `edgeBack` fade when landing on a new route (e.g.
    // returning from `/flashcards` to Home after an interactive swipe-back).
    coordinator.gestureBridge.handleScriptMessage([
      "channel": "edgeBack",
      "t": "cancel",
      "to": 0,
    ])
    applyEffectiveVisibility(animated: animated)
    layoutBarIfNeeded()
  }

  @MainActor
  private var isEffectivelyVisible: Bool {
    guard let coordinator = coordinator, let args = currentArgs else { return false }
    if coordinator.isReaderMode || coordinator.chromeMode == "settings" {
      return false
    }
    if !args.visible {
      return false
    }
    // In iPad regular width, Home uses the top floating `UITabBar` + N9
    // accessory container instead of the compact Home nav bar.
    if coordinator.chromeMode == "home" && coordinator.safeAreaBridge.currentSizeClass == "regular" {
      return false
    }
    return true
  }

  @MainActor
  private func applyEffectiveVisibility(animated: Bool) {
    guard let host = barHostView else { return }
    let visible = isEffectivelyVisible
    if animated && visible != !host.isHidden {
      if visible {
        host.isHidden = false
        host.alpha = 0
        UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
          host.alpha = 1
        }
      } else {
        UIView.animate(
          withDuration: 0.16,
          delay: 0,
          options: [.beginFromCurrentState, .allowUserInteraction],
          animations: { host.alpha = 0 },
          completion: { _ in
            if !self.isEffectivelyVisible {
              host.isHidden = true
              host.alpha = 1
            }
          }
        )
      }
    } else {
      host.isHidden = !visible
      host.alpha = 1
    }
    host.interceptsBarBackground = visible && isCollapsedApplied
    updateScrollEdgeEffectState()
  }

  @MainActor
  private func applyCollapsedState(_ collapsed: Bool, animated: Bool) {
    isCollapsedApplied = collapsed
    barHostView?.interceptsBarBackground = isEffectivelyVisible && collapsed

    let reduceMotion = UIAccessibility.isReduceMotionEnabled
    let shouldAnimate = animated && !reduceMotion
    let targetAlpha: CGFloat = collapsed ? 1.0 : 0.0
    let targetTransform: CGAffineTransform = collapsed ? .identity : CGAffineTransform(translationX: 0, y: -4)

    let applyValues = {
      self.collapsedBackdropView?.alpha = targetAlpha
      self.titleLabel?.alpha = targetAlpha
      self.titleLabel?.transform = targetTransform
    }

    if shouldAnimate {
      UIView.animate(
        withDuration: 0.20,
        delay: 0,
        options: [.beginFromCurrentState, .curveEaseInOut, .allowUserInteraction],
        animations: applyValues
      )
    } else {
      applyValues()
    }
    updateScrollEdgeEffectState()
  }

  @MainActor
  private func layoutBarIfNeeded() {
    guard let coordinator = coordinator, let host = barHostView else { return }
    let containerBounds = coordinator.navBarContainer.bounds
    guard containerBounds.width > 0 else { return }

    let rootInsets = coordinator.rootViewController?.view.safeAreaInsets ?? coordinator.navBarContainer.safeAreaInsets
    let safeTop = rootInsets.top
    let safeLeft = rootInsets.left
    let safeRight = rootInsets.right
    let horizontalInset: CGFloat = coordinator.safeAreaBridge.currentSizeClass == "regular" ? 24.0 : 16.0

    let barHeight = safeTop + Self.barRowHeight + Self.topRowVerticalPadding * 2
    let targetHostFrame = CGRect(x: 0, y: 0, width: containerBounds.width, height: barHeight)
    if host.frame != targetHostFrame {
      host.frame = targetHostFrame
    }

    let isTierA = GlassSurface.currentTier() == .tierA
    let backdropExtra = isTierA ? Self.edgeFadeOverflow : 0
    let backdropFrame = CGRect(x: 0, y: 0, width: host.bounds.width, height: barHeight + backdropExtra)
    collapsedBackdropView?.frame = backdropFrame
    tierAFadeView?.frame = backdropFrame
    legacyBlurView?.frame = CGRect(x: 0, y: 0, width: host.bounds.width, height: barHeight)
    let scale = max(1.0, host.window?.screen.scale ?? UIScreen.main.scale)
    legacyHairlineView?.frame = CGRect(
      x: 0,
      y: barHeight - (1.0 / scale),
      width: host.bounds.width,
      height: 1.0 / scale
    )

    let rowY = safeTop + Self.topRowVerticalPadding
    rowView?.frame = CGRect(x: 0, y: rowY, width: host.bounds.width, height: Self.barRowHeight)

    // Size leading & trailing glass groups dynamically from their arranged controls.
    let leadingSize = leadingStack?.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize) ?? .zero
    let trailingSize = trailingStack?.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize) ?? .zero

    let leadingWidth = renderedLeading.isEmpty ? 0 : leadingSize.width
    let trailingWidth = renderedTrailing.isEmpty ? 0 : trailingSize.width

    leadingGlassView?.isHidden = renderedLeading.isEmpty
    trailingGlassView?.isHidden = renderedTrailing.isEmpty

    let leftEdge = safeLeft + horizontalInset
    let rightEdge = host.bounds.width - safeRight - horizontalInset

    leadingGlassView?.frame = CGRect(
      x: leftEdge,
      y: (Self.barRowHeight - Self.buttonSize) * 0.5,
      width: leadingWidth,
      height: Self.buttonSize
    )
    trailingGlassView?.frame = CGRect(
      x: rightEdge - trailingWidth,
      y: (Self.barRowHeight - Self.buttonSize) * 0.5,
      width: trailingWidth,
      height: Self.buttonSize
    )

    // Center title visually when room allows, and clamp safely between leading
    // and trailing button groups so text never collides with glass buttons.
    if let titleLabel = titleLabel {
      let minX = renderedLeading.isEmpty ? leftEdge : (leftEdge + leadingWidth + 10.0)
      let maxX = renderedTrailing.isEmpty ? rightEdge : (rightEdge - trailingWidth - 10.0)
      let availableWidth = max(0, maxX - minX)

      let symmetricHalf = max(
        renderedLeading.isEmpty ? horizontalInset : (leftEdge + leadingWidth + 10.0),
        renderedTrailing.isEmpty ? horizontalInset : (safeRight + horizontalInset + trailingWidth + 10.0)
      )
      let centeredWidth = max(0, host.bounds.width - symmetricHalf * 2)

      let titleFrame: CGRect
      if centeredWidth >= 100.0 || centeredWidth >= availableWidth {
        titleFrame = CGRect(
          x: (host.bounds.width - centeredWidth) * 0.5,
          y: 0,
          width: centeredWidth,
          height: Self.barRowHeight
        )
        titleLabel.textAlignment = .center
      } else {
        titleFrame = CGRect(
          x: minX,
          y: 0,
          width: availableWidth,
          height: Self.barRowHeight
        )
        titleLabel.textAlignment = renderedLeading.isEmpty ? .left : .center
      }
      // Preserve transform when applying collapsed frame.
      let savedTransform = titleLabel.transform
      titleLabel.transform = .identity
      titleLabel.frame = titleFrame
      titleLabel.transform = savedTransform
    }
  }

  @MainActor
  private func refreshAppearance() {
    guard let coordinator = coordinator else { return }
    let tier = GlassSurface.currentTier()

    tierAFadeView?.updateTint(coordinator.surfaceColor)
    tierAFadeView?.isHidden = (tier != .tierA)

    if let blur = legacyBlurView {
      if tier == .tierA {
        blur.isHidden = true
      } else {
        blur.isHidden = false
        GlassSurface.applyEffect(
          to: blur,
          style: .regular,
          interactive: false,
          surfaceColor: coordinator.surfaceColor
        )
      }
    }
    legacyHairlineView?.isHidden = (tier == .tierA)

    if let leadingGlass = leadingGlassView {
      GlassSurface.applyContainerEffect(to: leadingGlass, spacing: Self.buttonSpacing)
    }
    if let trailingGlass = trailingGlassView {
      GlassSurface.applyContainerEffect(to: trailingGlass, spacing: Self.buttonSpacing)
    }

    if let args = currentArgs {
      updateTitleText(title: args.title, subtitle: args.subtitle)
    }
  }

  @MainActor
  private func updateTitleText(title: String, subtitle: String?) {
    guard let titleLabel = titleLabel else { return }
    let primaryColor = coordinator?.textPrimaryColor ?? .label
    let titleFont = UIFont.systemFont(ofSize: 16, weight: .semibold)

    if let subtitle = subtitle, !subtitle.isEmpty {
      let attributed = NSMutableAttributedString(
        string: title,
        attributes: [
          .font: titleFont,
          .foregroundColor: primaryColor,
        ]
      )
      attributed.append(
        NSAttributedString(
          string: " · \(subtitle)",
          attributes: [
            .font: UIFont.systemFont(ofSize: 15, weight: .regular),
            .foregroundColor: UIColor.secondaryLabel,
          ]
        )
      )
      titleLabel.attributedText = attributed
    } else {
      titleLabel.attributedText = nil
      titleLabel.font = titleFont
      titleLabel.textColor = primaryColor
      titleLabel.text = title
    }
  }

  // MARK: - Buttons & Native UIMenu Construction

  @MainActor
  private func rebuildAllItems() {
    rebuildItems(renderedLeading, in: leadingStack)
    rebuildItems(renderedTrailing, in: trailingStack)
    layoutBarIfNeeded()
  }

  @MainActor
  private func rebuildItems(_ items: [NavItemArgs], in stack: UIStackView?) {
    guard let stack = stack else { return }
    for view in stack.arrangedSubviews {
      stack.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    for item in items {
      let view = makeNavItemView(for: item)
      stack.addArrangedSubview(view)
    }
    layoutBarIfNeeded()
  }

  @MainActor
  private func makeNavItemView(for item: NavItemArgs) -> UIView {
    let hasSymbol = !(item.sfSymbol?.isEmpty ?? true)
    let hasTitle = !(item.title?.isEmpty ?? true)
    let hasMenu = !(item.menu?.isEmpty ?? true)
    let isDisabled = item.disabled ?? false

    // Read-only status label (e.g. FlashcardReview "3 / 20" progress indicator).
    if isDisabled && hasTitle && !hasSymbol && !hasMenu {
      let pill = UILabel()
      pill.text = item.title
      pill.font = UIFont.monospacedDigitSystemFont(ofSize: 13, weight: .medium)
      pill.textColor = .secondaryLabel
      pill.textAlignment = .right
      pill.isUserInteractionEnabled = false
      pill.accessibilityIdentifier = "lantern.nav.\(item.id)"
      pill.accessibilityLabel = item.accessibilityLabel ?? item.title
      pill.translatesAutoresizingMaskIntoConstraints = false
      NSLayoutConstraint.activate([
        pill.heightAnchor.constraint(equalToConstant: Self.buttonSize),
      ])
      return pill
    }

    var config = GlassSurface.buttonConfiguration(
      prominent: item.prominent ?? false,
      accentColor: coordinator?.accentColor
    )
    config.cornerStyle = .capsule

    let isCircleIcon = hasSymbol && !hasTitle
    let isAvatarCircle = !hasSymbol && hasTitle && (item.id == "avatar" || (item.title?.count ?? 0) <= 2)

    if isCircleIcon {
      let symbolConfig = UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)
      config.image = UIImage(systemName: item.sfSymbol!, withConfiguration: symbolConfig)
      config.contentInsets = .zero
    } else if isAvatarCircle {
      let baseFont = UIFont.systemFont(ofSize: 15, weight: .semibold)
      let serifFont: UIFont = {
        if let desc = baseFont.fontDescriptor.withDesign(.serif) {
          return UIFont(descriptor: desc, size: 15)
        }
        return baseFont
      }()
      config.attributedTitle = AttributedString(
        item.title ?? "",
        attributes: AttributeContainer([.font: serifFont])
      )
      config.contentInsets = .zero
    } else {
      if hasSymbol {
        let symbolConfig = UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
        config.image = UIImage(systemName: item.sfSymbol!, withConfiguration: symbolConfig)
        config.imagePadding = 6
      }
      if hasTitle {
        config.title = item.title
      }
      config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 14)
    }

    // Semantic tint for sync states; keep regular buttons crisp ink.
    if item.id == "sync" {
      if item.sfSymbol == "checkmark" {
        config.baseForegroundColor = .systemGreen
      } else if item.sfSymbol == "exclamationmark.circle" {
        config.baseForegroundColor = .systemRed
      } else {
        config.baseForegroundColor = coordinator?.textPrimaryColor ?? .label
      }
    } else if !(item.prominent ?? false) {
      config.baseForegroundColor = coordinator?.textPrimaryColor ?? .label
    }

    let button = UIButton(configuration: config, primaryAction: nil)
    button.isEnabled = !isDisabled
    button.accessibilityIdentifier = "lantern.nav.\(item.id)"
    button.accessibilityLabel = item.accessibilityLabel ?? item.title ?? item.id
    button.translatesAutoresizingMaskIntoConstraints = false

    if isCircleIcon || isAvatarCircle {
      NSLayoutConstraint.activate([
        button.widthAnchor.constraint(equalToConstant: Self.buttonSize),
        button.heightAnchor.constraint(equalToConstant: Self.buttonSize),
      ])
    } else {
      NSLayoutConstraint.activate([
        button.heightAnchor.constraint(equalToConstant: Self.buttonSize),
      ])
    }

    if hasMenu, let menuNodes = item.menu {
      button.menu = buildMenu(nodes: menuNodes, actionId: item.id)
      button.showsMenuAsPrimaryAction = true
    } else {
      let actionId = item.id
      button.addAction(
        UIAction { [weak self] _ in
          self?.emitNavAction(actionId: actionId, menuItemId: nil, haptic: true)
        },
        for: .touchUpInside
      )
    }

    if item.badgeDot == true {
      let dot = UIView()
      dot.backgroundColor = (item.id == "sync" && item.sfSymbol == "exclamationmark.circle")
        ? .systemRed
        : (coordinator?.accentColor ?? .systemOrange)
      dot.layer.cornerRadius = 4.0
      dot.layer.borderWidth = 1.5
      dot.layer.borderColor = (coordinator?.surfaceColor ?? .systemBackground).cgColor
      dot.isUserInteractionEnabled = false
      dot.translatesAutoresizingMaskIntoConstraints = false
      button.addSubview(dot)
      NSLayoutConstraint.activate([
        dot.widthAnchor.constraint(equalToConstant: 8.0),
        dot.heightAnchor.constraint(equalToConstant: 8.0),
        dot.topAnchor.constraint(equalTo: button.topAnchor, constant: 6.0),
        dot.trailingAnchor.constraint(equalTo: button.trailingAnchor, constant: -6.0),
      ])
    }

    // Subtle continuous rotation on the syncing symbol when motion is allowed.
    if item.id == "sync", item.sfSymbol == "arrow.clockwise", !UIAccessibility.isReduceMotionEnabled {
      DispatchQueue.main.async {
        guard let imageView = button.imageView else { return }
        if imageView.layer.animation(forKey: Self.syncSpinAnimationKey) == nil {
          let spin = CABasicAnimation(keyPath: "transform.rotation.z")
          spin.fromValue = 0
          spin.toValue = Double.pi * 2
          spin.duration = 1.0
          spin.repeatCount = .infinity
          spin.isRemovedOnCompletion = false
          imageView.layer.add(spin, forKey: Self.syncSpinAnimationKey)
        }
      }
    }

    return button
  }

  @MainActor
  private func buildMenu(nodes: [NavMenuNodeArgs], actionId: String) -> UIMenu {
    let elements = nodes.map { buildMenuElement($0, actionId: actionId) }
    return UIMenu(title: "", children: elements)
  }

  @MainActor
  private func buildMenuElement(_ node: NavMenuNodeArgs, actionId: String) -> UIMenuElement {
    let image = node.sfSymbol.flatMap { UIImage(systemName: $0) }
    if let children = node.children, !children.isEmpty {
      let childElements = children.map { buildMenuElement($0, actionId: actionId) }
      let options: UIMenu.Options = (node.inline == true) ? .displayInline : []
      return UIMenu(title: node.title, image: image, options: options, children: childElements)
    }

    var attributes: UIMenuElement.Attributes = []
    if node.destructive == true { attributes.insert(.destructive) }
    if node.disabled == true { attributes.insert(.disabled) }

    let nodeId = node.id
    let action = UIAction(
      title: node.title,
      subtitle: node.subtitle,
      image: image,
      attributes: attributes,
      state: (node.checked == true) ? .on : .off
    ) { [weak self] _ in
      self?.emitNavAction(actionId: actionId, menuItemId: nodeId, haptic: false)
    }
    return action
  }

  @MainActor
  private func emitNavAction(actionId: String, menuItemId: String?, haptic: Bool) {
    if haptic {
      let generator = UIImpactFeedbackGenerator(style: .light)
      generator.impactOccurred()
    }
    guard let plugin = coordinator?.plugin else { return }
    do {
      try plugin.trigger(
        "navAction",
        data: NavActionEvent(actionId: actionId, menuItemId: menuItemId)
      )
    } catch {
      // Non-fatal: plugin listeners may not be attached yet.
    }
  }

  // MARK: - Clearances & Inspection

  @MainActor
  private func measuredClearance(in rootView: UIView) -> CGFloat {
    guard isEffectivelyVisible, let host = barHostView, !host.isHidden else {
      return 0
    }
    let frameInRoot = host.convert(host.bounds, to: rootView)
    guard !frameInRoot.isEmpty, frameInRoot.height > 0 else { return 0 }
    return max(0, frameInRoot.maxY)
  }

  @MainActor
  private func barSnapshot(in rootView: UIView) -> NativeChromeBarSnapshot {
    guard let coordinator = coordinator, let host = barHostView else { return .hidden }
    let containerOpacity = Double(
      coordinator.navBarContainer.layer.presentation()?.opacity
        ?? coordinator.navBarContainer.layer.opacity
    )
    let effectiveAlpha = Double(host.alpha) * containerOpacity
    let visible =
      isEffectivelyVisible
      && !coordinator.navBarContainer.isHidden
      && !host.isHidden
      && effectiveAlpha > 0.01
    let frame = host.convert(host.bounds, to: rootView)
    return NativeChromeBarSnapshot(
      visible: visible,
      alpha: visible ? effectiveAlpha : 0.0,
      height: visible ? Double(frame.height) : 0.0,
      frame: NativeChromeRect(
        x: Double(frame.origin.x),
        y: Double(frame.origin.y),
        width: Double(frame.size.width),
        height: Double(frame.size.height)
      )
    )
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
  @objc public func syncNavBar(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SyncNavBarArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.resolve()
          return
        }
        if let module = self.coordinator.module(named: "NativeNavBarModule") as? NativeNavBarModule {
          module.apply(args)
        }
        invoke.resolve()
      }
    }
  }
}
