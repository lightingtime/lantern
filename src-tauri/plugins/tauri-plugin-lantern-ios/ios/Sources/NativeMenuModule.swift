// Native iOS context menu (with P5-1 elastic cover lift preview), pull-down
// `UIMenu` (for simple `Select`), and system `UIAlertController` (for
// `ConfirmDialog` and "New Collection" text input).
//
// Zero-file-conflict M2 N3 module:
// - Discovered dynamically by `NativeChromeCoordinator` via `NSClassFromString("NativeMenuModule")`.
// - Extends `LanternIOSPlugin` with `presentContextMenu` and `presentAlert` commands.
// - Enforces single-instance mutual exclusion so rapid long-presses never cross
//   `requestId`s (a newer request cancels & dismisses the active one with `null`).
// - Enforces `/reader/*` zero-glass invariant: entering reader mode dismisses
//   any active menu immediately and rejects new context-menu presentations.

import Tauri
import UIKit

// MARK: - Wire Payloads (Frozen in N1 `models.rs`)

public struct NativeMenuRectArgs: Decodable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double

  public var cgRect: CGRect {
    CGRect(x: x, y: y, width: max(1, width), height: max(1, height))
  }
}

public struct NativeMenuNode: Decodable {
  public let id: String
  public let title: String
  public let subtitle: String?
  public let sfSymbol: String?
  public let destructive: Bool?
  public let checked: Bool?
  public let disabled: Bool?
  public let inline: Bool?
  public let children: [NativeMenuNode]?
}

public struct PresentContextMenuArgs: Decodable {
  public let requestId: String
  public let anchorRect: NativeMenuRectArgs
  public let coverPath: String?
  public let title: String?
  public let author: String?
  public let nodes: [NativeMenuNode]
}

public struct AlertActionArgs: Decodable {
  public let id: String
  public let title: String
  public let style: String
}

public struct AlertTextFieldArgs: Decodable {
  public let placeholder: String?
  public let defaultValue: String?
  public let submitActionId: String?
}

public struct PresentAlertArgs: Decodable {
  public let requestId: String
  public let title: String
  public let message: String?
  public let actions: [AlertActionArgs]
  public let textField: AlertTextFieldArgs?
}

private struct MenuResultEvent: Encodable {
  let requestId: String
  let actionId: String?
  let inputText: String?

  enum CodingKeys: String, CodingKey {
    case requestId
    case actionId
    case inputText
  }

  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(requestId, forKey: .requestId)
    if let actionId = actionId {
      try container.encode(actionId, forKey: .actionId)
    } else {
      try container.encodeNil(forKey: .actionId)
    }
    if let inputText = inputText {
      try container.encode(inputText, forKey: .inputText)
    }
  }
}

// MARK: - Transient Anchor Button (UIContextMenuInteraction Host)

/// Transparent `UIButton` placed at the measured `anchorRect` (and optionally
/// hosting the lifted book cover preview card). Uses UIKit's public
/// `showsMenuAsPrimaryAction` + `performPrimaryAction()` (iOS 17.4+) so the
/// menu opens with genuine Liquid Glass material, nested submenus, checkmarks,
/// SF Symbols, and exact `willDisplayMenuFor` / `willEndFor` lifecycle hooks.
@MainActor
private final class ContextMenuAnchorButton: UIButton {
  var onWillDisplay: ((UIContextMenuInteractionAnimating?) -> Void)?
  var onWillEnd: ((UIContextMenuInteractionAnimating?) -> Void)?
  var attachmentPointOverride: CGPoint?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    clipsToBounds = false
    accessibilityIdentifier = "lantern.nativeContextMenuAnchor"
    showsMenuAsPrimaryAction = true
    if #available(iOS 16.0, *) {
      preferredMenuElementOrder = .fixed
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func menuAttachmentPoint(for configuration: UIContextMenuConfiguration) -> CGPoint {
    if let override = attachmentPointOverride {
      return override
    }
    return super.menuAttachmentPoint(for: configuration)
  }

  override func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    willDisplayMenuFor configuration: UIContextMenuConfiguration,
    animator: UIContextMenuInteractionAnimating?
  ) {
    super.contextMenuInteraction(interaction, willDisplayMenuFor: configuration, animator: animator)
    onWillDisplay?(animator)
  }

  override func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    willEndFor configuration: UIContextMenuConfiguration,
    animator: UIContextMenuInteractionAnimating?
  ) {
    super.contextMenuInteraction(interaction, willEndFor: configuration, animator: animator)
    onWillEnd?(animator)
  }
}

// MARK: - Native Menu & Alert Module

@objc(NativeMenuModule)
@MainActor
public final class NativeMenuModule: NSObject, ChromeOverlayModule {
  public var moduleName: String { "NativeMenuModule" }

  private weak var coordinator: NativeChromeCoordinator?

  // Single-instance session tracking to prevent `requestId` races on rapid presses.
  private var activeRequestId: String?
  private var activeResultDelivered: Bool = false
  private var activeAnchorButton: ContextMenuAnchorButton?
  private var activeBackdropView: UIView?
  private var activePreviewCard: UIView?
  private weak var activeAlertController: UIAlertController?
  private var activeTextObserver: NSObjectProtocol?

  // When a context menu action immediately chains into a `UIAlertController`
  // (e.g. "New Collection"), UIKit may still be finishing the menu dismissal
  // transition. Queue the alert presentation until `willEndFor` completes.
  private var isContextMenuDismissing: Bool = false
  private var pendingAfterMenuDismiss: (() -> Void)?
  private var pendingDismissFallbackWorkItem: DispatchWorkItem?

  public required override init() {
    super.init()
  }

  public func attach(to coordinator: NativeChromeCoordinator) {
    self.coordinator = coordinator
  }

  public func chromeModeDidChange(_ mode: String, animated: Bool) {
    if mode == "reader" {
      dismissActiveSession(notifyCancel: true)
    }
  }

  public func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    let style: UIUserInterfaceStyle = (scheme == "dark") ? .dark : .light
    activeAnchorButton?.overrideUserInterfaceStyle = style
    activeBackdropView?.overrideUserInterfaceStyle = style
    activeAlertController?.overrideUserInterfaceStyle = style
  }

  // MARK: - Reusable `UIMenu` Builder (Also available to N4 / N5 / N9)

  public static func buildUIMenu(
    from nodes: [NativeMenuNode],
    title: String = "",
    onSelect: @escaping @MainActor (String) -> Void
  ) -> UIMenu {
    let elements = nodes.map { buildMenuElement(from: $0, onSelect: onSelect) }
    return UIMenu(title: title, children: elements)
  }

  private static func buildMenuElement(
    from node: NativeMenuNode,
    onSelect: @escaping @MainActor (String) -> Void
  ) -> UIMenuElement {
    let image = node.sfSymbol.flatMap { UIImage(systemName: $0) }

    if let children = node.children {
      var options: UIMenu.Options = []
      if node.inline == true {
        options.insert(.displayInline)
      }
      if node.destructive == true {
        options.insert(.destructive)
      }
      let childElements = children.map { buildMenuElement(from: $0, onSelect: onSelect) }
      return UIMenu(
        title: node.title,
        subtitle: node.subtitle,
        image: image,
        identifier: UIMenu.Identifier("lantern.menu.\(node.id)"),
        options: options,
        children: childElements
      )
    }

    var attributes: UIMenuElement.Attributes = []
    if node.destructive == true {
      attributes.insert(.destructive)
    }
    if node.disabled == true {
      attributes.insert(.disabled)
    }
    let state: UIMenuElement.State = (node.checked == true) ? .on : .off
    return UIAction(
      title: node.title,
      subtitle: node.subtitle,
      image: image,
      identifier: UIAction.Identifier("lantern.action.\(node.id)"),
      attributes: attributes,
      state: state
    ) { _ in
      MainActor.assumeIsolated {
        onSelect(node.id)
      }
    }
  }

  // MARK: - Context Menu Presentation (P5-1 Cover Preview + Liquid Glass UIMenu)

  public func presentContextMenu(_ args: PresentContextMenuArgs) {
    guard let coordinator = coordinator else {
      emitStandaloneCancel(requestId: args.requestId)
      return
    }

    // Hard `/reader/*` zero-glass switch: never present native glass menus in reader.
    if coordinator.isReaderMode || args.nodes.isEmpty {
      emitStandaloneCancel(requestId: args.requestId)
      return
    }

    dismissActiveSession(notifyCancel: true)

    let requestId = args.requestId
    activeRequestId = requestId
    activeResultDelivered = false
    isContextMenuDismissing = false

    let container = coordinator.contextMenuAnchorContainer
    let uiStyle: UIUserInterfaceStyle = (coordinator.themeScheme == "dark") ? .dark : .light
    let hasCoverPreview = (args.coverPath != nil) || (args.title != nil)
    let clampedAnchor = clampedAnchorRect(args.anchorRect.cgRect, in: container.bounds)

    let menu = Self.buildUIMenu(from: args.nodes) { [weak self] actionId in
      self?.handleMenuActionSelected(requestId: requestId, actionId: actionId)
    }

    if #available(iOS 17.4, *) {
      presentModernMenu(
        requestId: requestId,
        menu: menu,
        anchorFrame: clampedAnchor,
        hasCoverPreview: hasCoverPreview,
        coverPath: args.coverPath,
        title: args.title,
        author: args.author,
        uiStyle: uiStyle,
        in: container
      )
    } else {
      presentLegacyActionSheet(
        requestId: requestId,
        args: args,
        anchorFrame: clampedAnchor,
        uiStyle: uiStyle,
        in: container
      )
    }
  }

  @available(iOS 17.4, *)
  private func presentModernMenu(
    requestId: String,
    menu: UIMenu,
    anchorFrame: CGRect,
    hasCoverPreview: Bool,
    coverPath: String?,
    title: String?,
    author: String?,
    uiStyle: UIUserInterfaceStyle,
    in container: UIView
  ) {
    var backdropView: UIView?
    var previewCard: UIView?
    let menuAnchorFrame: CGRect
    let liftedPreviewCenter: CGPoint
    let liftedPreviewScale: CGFloat

    if hasCoverPreview {
      let backdrop = makePreviewBackdrop(frame: container.bounds, uiStyle: uiStyle)
      backdrop.alpha = 0
      container.addSubview(backdrop)
      backdropView = backdrop
      activeBackdropView = backdrop

      let card = makeCoverPreviewCard(
        size: anchorFrame.size,
        coverPath: coverPath,
        title: title,
        author: author,
        uiStyle: uiStyle
      )
      card.frame = anchorFrame
      card.isUserInteractionEnabled = false
      container.addSubview(card)
      previewCard = card
      activePreviewCard = card

      let safeInsets = container.safeAreaInsets
      let maxPreviewHeight = max(120, min(220, container.bounds.height * 0.27))
      let naturalScale: CGFloat = 1.05
      let heightLimitedScale = anchorFrame.height > 0 ? (maxPreviewHeight / anchorFrame.height) : naturalScale
      liftedPreviewScale = min(naturalScale, max(0.75, heightLimitedScale))
      let liftedWidth = anchorFrame.width * liftedPreviewScale
      let liftedHeight = anchorFrame.height * liftedPreviewScale

      // Reserve enough vertical space below the lifted cover for the Liquid Glass
      // `UIMenu` so the menu opens cleanly underneath the cover without overlapping it.
      let reservedMenuHeight: CGFloat = min(440, container.bounds.height * 0.52)
      let topLimit = safeInsets.top + 18
      let maxTopForMenuRoom = max(
        topLimit,
        container.bounds.height - safeInsets.bottom - reservedMenuHeight - liftedHeight - 16
      )
      let targetTop = min(max(topLimit, anchorFrame.minY), maxTopForMenuRoom)
      let targetLeft = min(
        max(16, anchorFrame.minX),
        max(16, container.bounds.width - liftedWidth - 16)
      )
      liftedPreviewCenter = CGPoint(
        x: targetLeft + liftedWidth * 0.5,
        y: targetTop + liftedHeight * 0.5
      )
      // Anchor the UIMenu 10pt below the lifted cover so it never overlaps the preview.
      let menuAnchorY = min(
        targetTop + liftedHeight + 10,
        max(topLimit, container.bounds.height - safeInsets.bottom - 12)
      )
      menuAnchorFrame = CGRect(x: targetLeft, y: menuAnchorY, width: max(120, liftedWidth), height: 2)
    } else {
      menuAnchorFrame = anchorFrame
      liftedPreviewCenter = CGPoint(x: anchorFrame.midX, y: anchorFrame.midY)
      liftedPreviewScale = 1.0
    }

    let restPreviewCenter = CGPoint(x: anchorFrame.midX, y: anchorFrame.midY)
    let anchorButton = ContextMenuAnchorButton(frame: menuAnchorFrame)
    anchorButton.overrideUserInterfaceStyle = uiStyle
    anchorButton.menu = menu
    if hasCoverPreview {
      anchorButton.attachmentPointOverride = CGPoint(x: anchorButton.bounds.midX, y: anchorButton.bounds.maxY)
    }

    anchorButton.onWillDisplay = { [weak self, weak backdropView, weak previewCard] animator in
      guard let self = self, self.activeRequestId == requestId else { return }
      if hasCoverPreview {
        let feedback = UIImpactFeedbackGenerator(style: .medium)
        feedback.impactOccurred()
        let liftBlock = {
          backdropView?.alpha = 1
          previewCard?.center = liftedPreviewCenter
          previewCard?.transform = CGAffineTransform(scaleX: liftedPreviewScale, y: liftedPreviewScale)
          previewCard?.layer.shadowOpacity = 0.30
          previewCard?.layer.shadowRadius = 22
          previewCard?.layer.shadowOffset = CGSize(width: 0, height: 12)
        }
        if let animator = animator {
          animator.addAnimations(liftBlock)
        } else {
          UIView.animate(
            withDuration: 0.36,
            delay: 0,
            usingSpringWithDamping: 0.76,
            initialSpringVelocity: 0.55,
            options: [.allowUserInteraction, .beginFromCurrentState],
            animations: liftBlock
          )
        }
      }
    }

    anchorButton.onWillEnd = { [weak self, weak anchorButton, weak backdropView, weak previewCard] animator in
      guard let self = self else { return }
      let isCurrent = (self.activeAnchorButton === anchorButton)
      if isCurrent {
        self.isContextMenuDismissing = true
      }

      let settleBlock = {
        backdropView?.alpha = 0
        previewCard?.center = restPreviewCenter
        previewCard?.transform = .identity
        previewCard?.layer.shadowOpacity = 0.10
        previewCard?.layer.shadowRadius = 6
        previewCard?.layer.shadowOffset = CGSize(width: 0, height: 3)
      }

      let cleanupBlock: @MainActor () -> Void = { [weak self, weak anchorButton, weak backdropView, weak previewCard] in
        anchorButton?.removeFromSuperview()
        previewCard?.removeFromSuperview()
        backdropView?.removeFromSuperview()
        guard let self = self else { return }
        if self.activeAnchorButton === anchorButton {
          self.activeAnchorButton = nil
          self.activeBackdropView = nil
          self.activePreviewCard = nil
          self.isContextMenuDismissing = false
          if self.activeRequestId == requestId && !self.activeResultDelivered {
            self.emitResult(requestId: requestId, actionId: nil)
          }
          self.flushPendingAfterMenuDismiss()
        }
      }

      if let animator = animator {
        animator.addAnimations(settleBlock)
        animator.addCompletion {
          MainActor.assumeIsolated { cleanupBlock() }
        }
      } else {
        UIView.animate(
          withDuration: 0.20,
          delay: 0,
          options: [.curveEaseOut, .beginFromCurrentState],
          animations: settleBlock,
          completion: { _ in
            MainActor.assumeIsolated { cleanupBlock() }
          }
        )
      }
    }

    container.addSubview(anchorButton)
    container.layoutIfNeeded()
    activeAnchorButton = anchorButton

    // Defer one runloop turn if the view is not yet attached to a window, or trigger immediately.
    if anchorButton.window != nil {
      anchorButton.performPrimaryAction()
    } else {
      DispatchQueue.main.async { [weak self, weak anchorButton] in
        MainActor.assumeIsolated {
          guard let self = self, self.activeRequestId == requestId, let button = anchorButton else { return }
          if button.window != nil {
            button.performPrimaryAction()
          } else {
            self.dismissActiveSession(notifyCancel: true)
          }
        }
      }
    }
  }

  private func handleMenuActionSelected(requestId: String, actionId: String) {
    guard activeRequestId == requestId else { return }
    isContextMenuDismissing = true
    emitResult(requestId: requestId, actionId: actionId)
  }

  // MARK: - iOS 15–17.3 ActionSheet Fallback

  private func presentLegacyActionSheet(
    requestId: String,
    args: PresentContextMenuArgs,
    anchorFrame: CGRect,
    uiStyle: UIUserInterfaceStyle,
    in container: UIView
  ) {
    guard let presenter = resolveTopPresenter() else {
      emitResult(requestId: requestId, actionId: nil)
      return
    }
    let sheet = UIAlertController(title: args.title, message: nil, preferredStyle: .actionSheet)
    sheet.overrideUserInterfaceStyle = uiStyle
    for leaf in flattenLeaves(from: args.nodes) {
      let style: UIAlertAction.Style = (leaf.destructive == true) ? .destructive : .default
      // An action sheet has no second line.
      let title = [leaf.title, leaf.subtitle].compactMap { $0 }.joined(separator: " · ")
      let action = UIAlertAction(title: title, style: style) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.activeAlertController = nil
          self?.emitResult(requestId: requestId, actionId: leaf.id)
        }
      }
      action.isEnabled = !(leaf.disabled ?? false)
      sheet.addAction(action)
    }
    sheet.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.activeAlertController = nil
        self?.emitResult(requestId: requestId, actionId: nil)
      }
    })
    if let popover = sheet.popoverPresentationController {
      popover.sourceView = container
      popover.sourceRect = anchorFrame
    }
    activeAlertController = sheet
    presenter.present(sheet, animated: true)
  }

  private func flattenLeaves(from nodes: [NativeMenuNode]) -> [NativeMenuNode] {
    var result: [NativeMenuNode] = []
    for node in nodes {
      if let children = node.children {
        result.append(contentsOf: flattenLeaves(from: children))
      } else {
        result.append(node)
      }
    }
    return result
  }

  // MARK: - System Alert Presentation (`ConfirmDialog` & "New Collection")

  public func presentAlert(_ args: PresentAlertArgs) {
    guard coordinator != nil else {
      emitStandaloneCancel(requestId: args.requestId)
      return
    }

    // If a context menu just fired an action (e.g. "New Collection") and is still
    // running its dismissal transition, wait for `willEndFor` completion so UIKit
    // never drops `present(alert)` on a busy presentation controller.
    if isContextMenuDismissing && activeResultDelivered {
      let work: () -> Void = { [weak self] in
        self?.presentAlertNow(args)
      }
      pendingAfterMenuDismiss = work
      pendingDismissFallbackWorkItem?.cancel()
      let fallback = DispatchWorkItem { [weak self] in
        MainActor.assumeIsolated {
          self?.isContextMenuDismissing = false
          self?.flushPendingAfterMenuDismiss()
        }
      }
      pendingDismissFallbackWorkItem = fallback
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.32, execute: fallback)
      return
    }

    presentAlertNow(args)
  }

  private func presentAlertNow(_ args: PresentAlertArgs) {
    let previousAlert = activeAlertController
    dismissActiveSession(notifyCancel: true, dismissAlertAnimated: false)

    let requestId = args.requestId
    activeRequestId = requestId
    activeResultDelivered = false

    let show: @MainActor () -> Void = { [weak self] in
      guard let self = self, self.activeRequestId == requestId else { return }
      guard let presenter = self.resolveTopPresenter() else {
        self.emitResult(requestId: requestId, actionId: nil)
        return
      }

      let alert = UIAlertController(
        title: args.title,
        message: args.message,
        preferredStyle: .alert
      )
      if let scheme = self.coordinator?.themeScheme {
        alert.overrideUserInterfaceStyle = (scheme == "dark") ? .dark : .light
      }

      weak var alertTextField: UITextField?
      weak var submitAction: UIAlertAction?
      let submitActionId = args.textField?.submitActionId

      if let tfSpec = args.textField {
        alert.addTextField { tf in
          tf.placeholder = tfSpec.placeholder
          tf.text = tfSpec.defaultValue
          tf.clearButtonMode = .whileEditing
          tf.returnKeyType = .done
          alertTextField = tf
        }
      }

      for actionSpec in args.actions {
        let style: UIAlertAction.Style
        switch actionSpec.style {
        case "cancel":
          style = .cancel
        case "destructive":
          style = .destructive
        default:
          style = .default
        }

        let action = UIAlertAction(title: actionSpec.title, style: style) { [weak self] _ in
          MainActor.assumeIsolated {
            guard let self = self else { return }
            self.clearTextObserver()
            if self.activeAlertController === alert {
              self.activeAlertController = nil
            }
            let text = (args.textField != nil && style != .cancel) ? (alertTextField?.text ?? "") : nil
            self.emitResult(requestId: requestId, actionId: actionSpec.id, inputText: text)
          }
        }
        alert.addAction(action)
        if let submitId = submitActionId, actionSpec.id == submitId {
          submitAction = action
        } else if submitAction == nil && style == .default {
          submitAction = action
        }
      }

      if let tf = alertTextField, let submit = submitAction, submitActionId != nil {
        let updateEnabled = {
          let trimmed = (tf.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
          submit.isEnabled = !trimmed.isEmpty
        }
        updateEnabled()
        self.activeTextObserver = NotificationCenter.default.addObserver(
          forName: UITextField.textDidChangeNotification,
          object: tf,
          queue: .main
        ) { _ in
          MainActor.assumeIsolated { updateEnabled() }
        }
      }

      if let preferred = submitAction, preferred.style != .destructive {
        alert.preferredAction = preferred
      }

      self.activeAlertController = alert
      presenter.present(alert, animated: true)
    }

    if let previousAlert = previousAlert, previousAlert.presentingViewController != nil {
      previousAlert.dismiss(animated: false) {
        MainActor.assumeIsolated { show() }
      }
    } else {
      show()
    }
  }

  // MARK: - Cover Lift Preview Construction (P5-1 + Risk ① Paper Card Fallback)

  private func makePreviewBackdrop(frame: CGRect, uiStyle: UIUserInterfaceStyle) -> UIView {
    let container = UIView(frame: frame)
    container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    container.isUserInteractionEnabled = false
    container.overrideUserInterfaceStyle = uiStyle

    if UIAccessibility.isReduceTransparencyEnabled {
      container.backgroundColor = (uiStyle == .dark)
        ? UIColor.black.withAlphaComponent(0.45)
        : UIColor.black.withAlphaComponent(0.24)
      return container
    }

    let blur = UIVisualEffectView(
      effect: UIBlurEffect(style: uiStyle == .dark ? .systemUltraThinMaterialDark : .systemUltraThinMaterialLight)
    )
    blur.frame = container.bounds
    blur.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    blur.alpha = 0.72
    container.addSubview(blur)

    let dim = UIView(frame: container.bounds)
    dim.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    dim.backgroundColor = UIColor.black.withAlphaComponent(uiStyle == .dark ? 0.30 : 0.14)
    container.addSubview(dim)
    return container
  }

  private func makeCoverPreviewCard(
    size: CGSize,
    coverPath: String?,
    title: String?,
    author: String?,
    uiStyle: UIUserInterfaceStyle
  ) -> UIView {
    let shadowHost = UIView(frame: CGRect(origin: .zero, size: size))
    shadowHost.backgroundColor = .clear
    shadowHost.clipsToBounds = false
    shadowHost.accessibilityIdentifier = "lantern.nativeCoverPreview"
    shadowHost.layer.shadowColor = UIColor.black.cgColor
    shadowHost.layer.shadowOpacity = 0.16
    shadowHost.layer.shadowRadius = 10
    shadowHost.layer.shadowOffset = CGSize(width: 0, height: 5)
    shadowHost.layer.cornerRadius = 8
    shadowHost.layer.cornerCurve = .continuous

    let clipped = UIView(frame: shadowHost.bounds)
    clipped.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    clipped.layer.cornerRadius = 8
    clipped.layer.cornerCurve = .continuous
    clipped.clipsToBounds = true
    shadowHost.addSubview(clipped)

    if let image = loadCoverImage(from: coverPath) {
      let imageView = UIImageView(image: image)
      imageView.frame = clipped.bounds
      imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      imageView.contentMode = .scaleAspectFill
      clipped.addSubview(imageView)
    } else {
      // Risk ① mitigation: paper-styled typographic card when no cover file is available.
      let paper = makePaperFallbackView(
        frame: clipped.bounds,
        title: title,
        author: author,
        uiStyle: uiStyle
      )
      clipped.addSubview(paper)
    }

    // Subtle book spine highlight matching `BookGrid`'s paper cover aesthetic.
    let spine = SpineOverlayView(frame: clipped.bounds)
    spine.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    spine.isUserInteractionEnabled = false
    clipped.addSubview(spine)

    return shadowHost
  }

  private func makePaperFallbackView(
    frame: CGRect,
    title: String?,
    author: String?,
    uiStyle: UIUserInterfaceStyle
  ) -> UIView {
    let card = UIView(frame: frame)
    card.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    let paperBg = coordinator?.surfaceColor ?? (uiStyle == .dark ? .secondarySystemBackground : .systemBackground)
    card.backgroundColor = paperBg
    card.layer.borderWidth = 0.5
    card.layer.borderColor = UIColor.separator.withAlphaComponent(0.35).cgColor

    let stack = UIStackView()
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 6
    stack.translatesAutoresizingMaskIntoConstraints = false

    let titleLabel = UILabel()
    titleLabel.text = title?.isEmpty == false ? title : "Lantern"
    titleLabel.numberOfLines = 4
    titleLabel.textAlignment = .center
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.textColor = coordinator?.textPrimaryColor ?? .label
    let titleSize: CGFloat = frame.width < 110 ? 12 : 15
    if let serifDesc = UIFontDescriptor.preferredFontDescriptor(withTextStyle: .headline)
      .withDesign(.serif)
    {
      titleLabel.font = UIFont(descriptor: serifDesc, size: titleSize)
    } else {
      titleLabel.font = UIFont.systemFont(ofSize: titleSize, weight: .semibold)
    }
    stack.addArrangedSubview(titleLabel)

    if let author = author, !author.isEmpty {
      let authorLabel = UILabel()
      authorLabel.text = author
      authorLabel.numberOfLines = 2
      authorLabel.textAlignment = .center
      authorLabel.lineBreakMode = .byTruncatingTail
      authorLabel.textColor = .secondaryLabel
      authorLabel.font = UIFont.systemFont(ofSize: frame.width < 110 ? 10 : 12, weight: .regular)
      stack.addArrangedSubview(authorLabel)
    }

    card.addSubview(stack)
    let inset: CGFloat = frame.width < 110 ? 8 : 14
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(greaterThanOrEqualTo: card.leadingAnchor, constant: inset + 4),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: card.trailingAnchor, constant: -inset),
      stack.centerYAnchor.constraint(equalTo: card.centerYAnchor),
      stack.centerXAnchor.constraint(equalTo: card.centerXAnchor),
      stack.topAnchor.constraint(greaterThanOrEqualTo: card.topAnchor, constant: inset),
      stack.bottomAnchor.constraint(lessThanOrEqualTo: card.bottomAnchor, constant: -inset),
    ])
    return card
  }

  private func loadCoverImage(from rawPath: String?) -> UIImage? {
    guard let raw = rawPath?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    if raw.hasPrefix("data:image/"), let commaIndex = raw.firstIndex(of: ",") {
      let encoded = String(raw[raw.index(after: commaIndex)...])
      if let data = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters) {
        return UIImage(data: data)
      }
      return nil
    }
    let filePath: String
    if raw.hasPrefix("file://"), let url = URL(string: raw) {
      filePath = url.path
    } else {
      filePath = raw
    }
    guard FileManager.default.fileExists(atPath: filePath) else {
      return nil
    }
    return UIImage(contentsOfFile: filePath)
  }

  // MARK: - Session Teardown & Result Emission

  private func dismissActiveSession(notifyCancel: Bool, dismissAlertAnimated: Bool = false) {
    pendingAfterMenuDismiss = nil
    pendingDismissFallbackWorkItem?.cancel()
    pendingDismissFallbackWorkItem = nil
    isContextMenuDismissing = false
    clearTextObserver()

    if let oldId = activeRequestId, !activeResultDelivered {
      activeResultDelivered = true
      activeRequestId = nil
      if notifyCancel {
        emitStandaloneCancel(requestId: oldId)
      }
    } else {
      activeRequestId = nil
    }

    if let button = activeAnchorButton {
      button.contextMenuInteraction?.dismissMenu()
      button.removeFromSuperview()
      activeAnchorButton = nil
    }
    activeBackdropView?.removeFromSuperview()
    activeBackdropView = nil
    activePreviewCard?.removeFromSuperview()
    activePreviewCard = nil

    if let alert = activeAlertController {
      activeAlertController = nil
      if alert.presentingViewController != nil {
        alert.dismiss(animated: dismissAlertAnimated)
      }
    }
  }

  private func flushPendingAfterMenuDismiss() {
    pendingDismissFallbackWorkItem?.cancel()
    pendingDismissFallbackWorkItem = nil
    guard let work = pendingAfterMenuDismiss else { return }
    pendingAfterMenuDismiss = nil
    work()
  }

  private func clearTextObserver() {
    if let token = activeTextObserver {
      NotificationCenter.default.removeObserver(token)
      activeTextObserver = nil
    }
  }

  private func emitResult(requestId: String, actionId: String?, inputText: String? = nil) {
    guard activeRequestId == requestId, !activeResultDelivered else { return }
    activeResultDelivered = true
    activeRequestId = nil
    let event = MenuResultEvent(requestId: requestId, actionId: actionId, inputText: inputText)
    do {
      try coordinator?.plugin?.trigger("menuResult", data: event)
    } catch {
      // Non-fatal: JS cleans up on unmount or next request.
    }
  }

  private func emitStandaloneCancel(requestId: String) {
    let event = MenuResultEvent(requestId: requestId, actionId: nil, inputText: nil)
    do {
      try coordinator?.plugin?.trigger("menuResult", data: event)
    } catch {
      // Non-fatal.
    }
  }

  private func clampedAnchorRect(_ rect: CGRect, in bounds: CGRect) -> CGRect {
    guard !bounds.isEmpty else { return rect }
    let width = min(max(1, rect.width), max(1, bounds.width - 16))
    let height = min(max(1, rect.height), max(1, bounds.height - 16))
    let x = min(max(8, rect.origin.x), max(8, bounds.width - width - 8))
    let y = min(max(8, rect.origin.y), max(8, bounds.height - height - 8))
    return CGRect(x: x, y: y, width: width, height: height)
  }

  private func resolveTopPresenter() -> UIViewController? {
    guard var top = coordinator?.rootViewController else { return nil }
    while let presented = top.presentedViewController, !presented.isBeingDismissed {
      top = presented
    }
    return top
  }
}

// MARK: - Subtle Paper Spine Overlay

private final class SpineOverlayView: UIView {
  private let gradientLayer = CAGradientLayer()

  override init(frame: CGRect) {
    super.init(frame: frame)
    gradientLayer.colors = [
      UIColor.black.withAlphaComponent(0.22).cgColor,
      UIColor.black.withAlphaComponent(0.06).cgColor,
      UIColor.white.withAlphaComponent(0.08).cgColor,
      UIColor.clear.cgColor,
    ]
    gradientLayer.locations = [0.0, 0.50, 0.67, 1.0]
    gradientLayer.startPoint = CGPoint(x: 0, y: 0.5)
    gradientLayer.endPoint = CGPoint(x: 1, y: 0.5)
    layer.addSublayer(gradientLayer)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    gradientLayer.frame = CGRect(x: 0, y: 0, width: min(12, bounds.width), height: bounds.height)
  }
}

// MARK: - `LanternIOSPlugin` N3 Command Extensions

extension LanternIOSPlugin {
  @objc public func presentContextMenu(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentContextMenuArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        if let menuModule = self.coordinator.module(named: "NativeMenuModule") as? NativeMenuModule {
          menuModule.presentContextMenu(args)
        } else {
          let cancel = MenuResultEvent(requestId: args.requestId, actionId: nil, inputText: nil)
          try? self.trigger("menuResult", data: cancel)
        }
        invoke.resolve()
      }
    }
  }

  @objc public func presentAlert(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentAlertArgs.self)
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated {
        guard let self = self else {
          invoke.reject("LanternIOSPlugin deallocated")
          return
        }
        if let menuModule = self.coordinator.module(named: "NativeMenuModule") as? NativeMenuModule {
          menuModule.presentAlert(args)
        } else {
          let cancel = MenuResultEvent(requestId: args.requestId, actionId: nil, inputText: nil)
          try? self.trigger("menuResult", data: cancel)
        }
        invoke.resolve()
      }
    }
  }
}
