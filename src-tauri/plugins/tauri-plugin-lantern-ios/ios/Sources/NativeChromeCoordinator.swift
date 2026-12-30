// Central coordinator for Lantern's native iOS chrome layer stack.
//
// Owns the zero-reparenting view hierarchy over `WKWebView`:
//   [0] WKWebView (never reparented, full-bleed)
//   [1] PassthroughTabHostView -> LanternTabBarController.view (child VC)
//   [2] PassthroughOverlayView (N3/N4/N5/N8/N9 overlay container slots)
//
// WKWebView scrollView pinch & touch coexistence inspired by `readium/swift-toolkit`
// (https://github.com/readium/swift-toolkit, BSD-3-Clause).

import Tauri
import UIKit
import WebKit

/// Extension protocol implemented by N2–N9 native overlay modules.
/// Each module exposes `@objc(NativeXxxModule)` inheriting from `NSObject` with
/// `required public override init()`.
@objc public protocol ChromeOverlayModule: AnyObject {
  var moduleName: String { get }
  func attach(to coordinator: NativeChromeCoordinator)
  @objc optional func chromeModeDidChange(_ mode: String, animated: Bool)
  @objc optional func themeDidChange(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  )
  @objc optional func overlaySuppressionDidChange(
    top: Bool,
    bottom: Bool,
    tabs: Bool,
    reason: String?
  )
  @objc optional func sizeClassDidChange(_ sizeClass: String)
  @objc optional func keyboardDidChange(height: CGFloat, visible: Bool)
  @objc optional func reduceTransparencyDidChange(_ reduced: Bool)
}

public struct NativeChromeInspectionSnapshot: Encodable {
  public let mode: String
  public let loadCount: UInt32
  public let liquidGlassActive: Bool
  public let reduceTransparency: Bool
  public let glassTier: String
  public let sizeClass: String
  public let pinchEnabled: Bool
  public let overlaySuppressedTop: Bool
  public let overlaySuppressedBottom: Bool
  public let overlaySuppressedTabs: Bool
  public let overlayReason: String?
  public let loadedModules: [String]
  public let metrics: NativeChromeMetrics
  public let tabBar: NativeChromeBarSnapshot
  public let navBar: NativeChromeBarSnapshot
  public let toolbar: NativeChromeBarSnapshot
  public let settingsNavBar: NativeChromeBarSnapshot
  public let ipadAccessory: NativeChromeBarSnapshot
  public let readerChromeVisible: Bool
  public let readerTopBar: NativeChromeBarSnapshot
  public let readerBottomBar: NativeChromeBarSnapshot
  public let readerSheetVisible: Bool
  public let readerZeroGlassEnforced: Bool
}

@MainActor
public final class NativeChromeCoordinator: NSObject {
  // Direct references pull each module's object file into the app from the static library.
  private static let moduleFactories: [(name: String, make: @MainActor () -> ChromeOverlayModule)] = [
    ("NativeTabBarModule", { NativeTabBarModule() }),
    ("NativeMenuModule", { NativeMenuModule() }),
    ("NativeNavBarModule", { NativeNavBarModule() }),
    ("NativeToolbarModule", { NativeToolbarModule() }),
    ("NativeSearchResultsModule", { NativeSearchResultsModule() }),
    ("NativeSettingsNavBarModule", { NativeSettingsNavBarModule() }),
    ("NativeIPadChromeModule", { NativeIPadChromeModule() }),
    ("NativeReaderChromeModule", { NativeReaderChromeModule() }),
    ("NativeReaderPanelsModule", { NativeReaderPanelsModule() }),
    ("NativeReaderSearchModule", { NativeReaderSearchModule() }),
    ("NativeBookTransitionOverlay", { NativeBookTransitionOverlay() }),
  ]

  public static let optionalModuleClassNames = moduleFactories.map(\.name)

  public private(set) weak var plugin: LanternIOSPlugin?
  public private(set) weak var webview: WKWebView?
  public private(set) weak var rootViewController: UIViewController?

  public let tabBarController = LanternTabBarController()
  public let tabHostView = PassthroughTabHostView()
  public let overlayView = PassthroughOverlayView()
  public let safeAreaBridge = SafeAreaBridge()
  public let gestureBridge = DrawerGestureBridge()
  public let editMenuGuard = ReaderEditMenuGuard()

  // Named overlay container slots reserved for N3 / N4 / N5 / N8 / N9.
  public let navBarContainer = PassthroughOverlayView()
  public let ipadAccessoryContainer = PassthroughOverlayView()
  public let settingsNavBarContainer = PassthroughOverlayView()
  public let toolbarContainer = PassthroughOverlayView()
  public let contextMenuAnchorContainer = PassthroughOverlayView()
  public let readerChromeContainer = PassthroughOverlayView()

  // Optional clearance & snapshot providers registered by N4 / N5 / N8 / N9 / Reader.
  public var navBarClearanceProvider: ((UIView) -> CGFloat)?
  public var toolbarClearanceProvider: ((UIView) -> CGFloat)?
  public var settingsTopBarClearanceProvider: ((UIView) -> CGFloat)?
  public var navBarSnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var toolbarSnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var settingsNavBarSnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var ipadAccessorySnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var readerChromeActiveProvider: (() -> Bool)?
  public var readerSheetHeaderActiveProvider: (() -> Bool)?
  public var readerTopBarSnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var readerBottomBarSnapshotProvider: ((UIView) -> NativeChromeBarSnapshot)?
  public var readerSheetVisibleProvider: (() -> Bool)?
  public var readerSearchSheetVisibleProvider: (() -> Bool)?

  public private(set) var chromeMode: String = "home"
  public private(set) var loadCount: UInt32 = 0
  public private(set) var pinchEnabled: Bool = true
  public private(set) var suppressedTop: Bool = false
  public private(set) var suppressedBottom: Bool = false
  public private(set) var suppressedTabs: Bool = false
  public private(set) var suppressionReason: String?
  public private(set) var loadedModules: [ChromeOverlayModule] = []

  // Theme state cached for late-attaching views / modules.
  public private(set) var themeScheme: String = "light"
  public private(set) var accentColor: UIColor = .systemIndigo
  public private(set) var surfaceColor: UIColor = .systemBackground
  public private(set) var textPrimaryColor: UIColor = .label

  public var isReaderMode: Bool {
    chromeMode == "reader"
  }

  public var canLocallyArmDrawer: Bool {
    chromeMode == "home"
      && !suppressedTabs
      && !suppressedTop
      && !tabBarController.isSearchActive
      && safeAreaBridge.currentSizeClass == "compact"
  }

  public func attach(webview: WKWebView, plugin: LanternIOSPlugin) {
    // Idempotency guard: Tauri's `onWebviewCreated` does not set `handle.loaded`.
    guard self.webview !== webview else { return }

    self.plugin = plugin
    self.webview = webview
    self.loadCount += 1

    guard let rootVC = resolveRootViewController(for: webview) else {
      return
    }
    self.rootViewController = rootVC

    installViewHierarchy(in: rootVC)
    safeAreaBridge.attach(webview: webview, rootView: rootVC.view, coordinator: self)
    gestureBridge.attach(webview: webview, coordinator: self)
    editMenuGuard.attach(webview: webview, coordinator: self)
    gestureBridge.registerDrawerFadeView(tabHostView)
    gestureBridge.registerDrawerFadeView(navBarContainer)
    gestureBridge.registerEdgeBackFadeView(navBarContainer)
    gestureBridge.registerEdgeBackFadeView(toolbarContainer)

    attachModules()
    applyChromeVisibility(animated: false)
    applyPinchState()
  }

  private func resolveRootViewController(for webview: WKWebView) -> UIViewController? {
    if let vc = plugin?.manager.viewController {
      return vc
    }
    var responder: UIResponder? = webview.next
    while let current = responder {
      if let vc = current as? UIViewController {
        return vc
      }
      responder = current.next
    }
    return webview.window?.rootViewController
  }

  private func installViewHierarchy(in rootVC: UIViewController) {
    let rootView = rootVC.view!

    // [1] LanternTabBarController hosted inside PassthroughTabHostView above WKWebView.
    if tabBarController.parent !== rootVC {
      rootVC.addChild(tabBarController)
      tabHostView.tabBarController = tabBarController
      tabHostView.frame = rootView.bounds
      tabHostView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      tabBarController.view.frame = tabHostView.bounds
      tabBarController.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      tabHostView.addSubview(tabBarController.view)
      rootView.addSubview(tabHostView)
      tabBarController.didMove(toParent: rootVC)
    }

    tabBarController.onLayoutMetricsChanged = { [weak self] in
      self?.safeAreaBridge.publishMetrics()
    }

    // [2] PassthroughOverlayView sibling above tabHostView.
    if overlayView.superview !== rootView {
      overlayView.frame = rootView.bounds
      overlayView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      rootView.addSubview(overlayView)

      let slots = [
        navBarContainer,
        ipadAccessoryContainer,
        settingsNavBarContainer,
        toolbarContainer,
        contextMenuAnchorContainer,
        readerChromeContainer,
      ]
      for slot in slots {
        slot.frame = overlayView.bounds
        slot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overlayView.addSubview(slot)
      }
    }

    overlayView.onLayoutMetricsChanged = { [weak self] in
      self?.safeAreaBridge.publishMetrics()
    }
  }

  private func attachModules() {
    guard loadedModules.isEmpty else { return }
    for (name, makeModule) in Self.moduleFactories {
      let module = makeModule()
      assert(module.moduleName == name)
      module.attach(to: self)
      loadedModules.append(module)
    }
  }

  public func module(named name: String) -> ChromeOverlayModule? {
    loadedModules.first { $0.moduleName == name }
  }

  // MARK: - Control-Channel Commands (N1)

  public func setChromeMode(_ mode: String, animated: Bool) {
    let normalized = Self.normalizeMode(mode)
    let changed = normalized != chromeMode
    chromeMode = normalized

    // Reader route hard zero-glass switch: immediately hide everything & cut gestures.
    if normalized == "reader" {
      gestureBridge.setEnabled(false)
      applyChromeVisibility(animated: false)
    } else {
      gestureBridge.setEnabled(true)
      applyChromeVisibility(animated: animated && changed)
    }

    for module in loadedModules {
      module.chromeModeDidChange?(normalized, animated: animated && normalized != "reader")
    }
    if changed || normalized == "reader" {
      editMenuGuard.invalidateContextMenu()
    }
    safeAreaBridge.publishMetrics(force: changed || normalized == "reader")
  }

  public func setTheme(
    scheme: String,
    accentHex: String,
    surfaceHex: String,
    textPrimaryHex: String
  ) {
    themeScheme = scheme
    if let c = GlassSurface.color(fromHex: accentHex) { accentColor = c }
    if let c = GlassSurface.color(fromHex: surfaceHex) { surfaceColor = c }
    if let c = GlassSurface.color(fromHex: textPrimaryHex) { textPrimaryColor = c }

    let uiStyle: UIUserInterfaceStyle = (scheme == "dark") ? .dark : .light
    tabBarController.overrideUserInterfaceStyle = uiStyle
    tabHostView.overrideUserInterfaceStyle = uiStyle
    overlayView.overrideUserInterfaceStyle = uiStyle

    for module in loadedModules {
      module.themeDidChange?(
        scheme: scheme,
        accentHex: accentHex,
        surfaceHex: surfaceHex,
        textPrimaryHex: textPrimaryHex
      )
    }
  }

  public func setOverlaySuppression(
    top: Bool,
    bottom: Bool,
    tabs: Bool,
    reason: String?
  ) {
    suppressedTop = top
    suppressedBottom = bottom
    suppressedTabs = tabs
    suppressionReason = reason
    applyChromeVisibility(animated: !isReaderMode)

    for module in loadedModules {
      module.overlaySuppressionDidChange?(
        top: top,
        bottom: bottom,
        tabs: tabs,
        reason: reason
      )
    }
    safeAreaBridge.publishMetrics()
  }

  public func setPinchEnabled(_ enabled: Bool) {
    pinchEnabled = enabled
    applyPinchState()
  }

  /// Called by N2/N9 modules to show or hide the native `UITabBarController`.
  public func setNativeTabBarVisible(_ visible: Bool, animated: Bool = false) {
    tabBarController.setNativeTabBarVisible(visible)
    applyChromeVisibility(animated: animated && !isReaderMode)
    safeAreaBridge.publishMetrics()
  }

  /// Called by reader chrome/panel modules when the reader's own native glass
  /// bars or native sheet headers activate or finish dismissing, preserving
  /// zero-glass (`overlayView.isHidden == true`) whenever reading undisturbed.
  public func refreshReaderChromeVisibility(animated: Bool = false) {
    applyChromeVisibility(animated: animated && !isReaderMode)
  }

  private func applyPinchState() {
    webview?.scrollView.pinchGestureRecognizer?.isEnabled = pinchEnabled
  }

  // MARK: - Bridge Callbacks

  public func handleSizeClassChange(_ sizeClass: String) {
    applyChromeVisibility(animated: false)
    for module in loadedModules {
      module.sizeClassDidChange?(sizeClass)
    }
  }

  public func handleKeyboardChange(height: CGFloat, visible: Bool) {
    editMenuGuard.invalidateContextMenu()
    applyChromeVisibility(animated: true)
    for module in loadedModules {
      module.keyboardDidChange?(height: height, visible: visible)
    }
  }

  public func handleReduceTransparencyChange(_ reduced: Bool) {
    for module in loadedModules {
      module.reduceTransparencyDidChange?(reduced)
    }
  }

  public func emitInsetsChange(_ metrics: NativeChromeMetrics) {
    guard let plugin = plugin else { return }
    do {
      try plugin.trigger("insetsChange", data: metrics)
    } catch {
      // Non-fatal: JS can always pull latest via `get_chrome_metrics`.
    }
  }

  // MARK: - Visibility & Measurement

  private func applyChromeVisibility(animated: Bool) {
    let reader = isReaderMode
    let keyboardHidesBottom =
      safeAreaBridge.isKeyboardVisible
      && !tabBarController.isSearchActive
      && safeAreaBridge.currentSizeClass == "compact"

    let tabBarActive = tabBarController.isNativeTabBarVisible || tabBarController.isSearchActive
    let hideTabHost =
      reader
      || !tabBarActive
      || (suppressedTabs && !tabBarController.isSearchActive)
      || keyboardHidesBottom
    let readerOverlayActive =
      reader
      && ((readerChromeActiveProvider?() ?? false) || (readerSheetHeaderActiveProvider?() ?? false))
    let hideOverlay = reader && !readerOverlayActive
    let hideNavBar = reader || suppressedTop || chromeMode == "settings"
    let hideToolbar = reader || suppressedBottom || safeAreaBridge.isKeyboardVisible
    let hideSettingsBar = reader || chromeMode != "settings"
    let hideIPadAccessory = reader || suppressedTop || chromeMode != "home" || safeAreaBridge.currentSizeClass != "regular"
    let hideReaderChrome = !readerOverlayActive

    let apply = {
      self.tabHostView.isHidden = hideTabHost
      self.tabHostView.alpha = hideTabHost ? 0 : 1
      self.overlayView.isHidden = hideOverlay
      self.overlayView.alpha = hideOverlay ? 0 : 1
      self.navBarContainer.isHidden = hideNavBar
      self.toolbarContainer.isHidden = hideToolbar
      self.settingsNavBarContainer.isHidden = hideSettingsBar
      self.ipadAccessoryContainer.isHidden = hideIPadAccessory
      self.readerChromeContainer.isHidden = hideReaderChrome
      self.readerChromeContainer.alpha = hideReaderChrome ? 0 : 1
    }

    if animated {
      UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: apply)
    } else {
      apply()
    }
  }

  public func measureClearances(in rootView: UIView) -> NativeClearances {
    if isReaderMode { return .zero }
    let tabBar = suppressedTabs ? 0 : tabBarController.measuredBottomTabBarClearance(in: rootView)
    let ipadTop = suppressedTabs ? 0 : tabBarController.measuredIPadTopTabBarClearance(in: rootView)
    let topBar = suppressedTop ? 0 : (navBarClearanceProvider?(rootView) ?? 0)
    let toolbar = suppressedBottom ? 0 : (toolbarClearanceProvider?(rootView) ?? 0)
    let settingsTop = chromeMode == "settings" ? (settingsTopBarClearanceProvider?(rootView) ?? 0) : 0
    return NativeClearances(
      topBar: topBar,
      tabBar: tabBar,
      toolbar: toolbar,
      ipadTopBar: ipadTop,
      settingsTopBar: settingsTop
    )
  }

  public func currentMetrics() -> NativeChromeMetrics {
    safeAreaBridge.snapshot()
  }

  public func inspectState() -> NativeChromeInspectionSnapshot {
    let metrics = safeAreaBridge.snapshot()
    let rootView = rootViewController?.view ?? overlayView

    let tabBarSnap = isReaderMode ? .hidden : tabBarController.tabBarSnapshot(in: rootView)
    let navSnap = isReaderMode ? .hidden : (navBarSnapshotProvider?(rootView) ?? .hidden)
    let toolbarSnap = isReaderMode ? .hidden : (toolbarSnapshotProvider?(rootView) ?? .hidden)
    let settingsSnap = isReaderMode ? .hidden : (settingsNavBarSnapshotProvider?(rootView) ?? .hidden)
    let ipadSnap = isReaderMode ? .hidden : (ipadAccessorySnapshotProvider?(rootView) ?? .hidden)
    let readerTopSnap = isReaderMode ? (readerTopBarSnapshotProvider?(rootView) ?? .hidden) : .hidden
    let readerBottomSnap = isReaderMode ? (readerBottomBarSnapshotProvider?(rootView) ?? .hidden) : .hidden
    let readerSheetVisible = isReaderMode
      ? ((readerSheetVisibleProvider?() ?? false) || (readerSearchSheetVisibleProvider?() ?? false))
      : false
    let readerChromeVisible = isReaderMode && (readerTopSnap.visible || readerBottomSnap.visible)

    // Zero-glass enforcement invariant: when in reader mode with menu hidden
    // and no native reader sheet presented, every native overlay and glass
    // layer must be strictly hidden. When the reader menu or sheet is raised,
    // all non-reader chrome remains hidden while `readerZeroGlassEnforced`
    // reflects that native reader glass is intentionally active.
    let readerZeroGlassOk = !isReaderMode || (
      tabHostView.isHidden
      && overlayView.isHidden
      && readerChromeContainer.isHidden
      && !gestureBridge.isEnabled
      && !tabBarSnap.visible
      && !navSnap.visible
      && !toolbarSnap.visible
      && !settingsSnap.visible
      && !ipadSnap.visible
      && !readerChromeVisible
      && !readerSheetVisible
    )

    return NativeChromeInspectionSnapshot(
      mode: chromeMode,
      loadCount: loadCount,
      liquidGlassActive: GlassSurface.isLiquidGlassActive,
      reduceTransparency: UIAccessibility.isReduceTransparencyEnabled,
      glassTier: GlassSurface.currentTier().rawValue,
      sizeClass: metrics.sizeClass,
      pinchEnabled: pinchEnabled,
      overlaySuppressedTop: suppressedTop,
      overlaySuppressedBottom: suppressedBottom,
      overlaySuppressedTabs: suppressedTabs,
      overlayReason: suppressionReason,
      loadedModules: loadedModules.map(\.moduleName),
      metrics: metrics,
      tabBar: tabBarSnap,
      navBar: navSnap,
      toolbar: toolbarSnap,
      settingsNavBar: settingsSnap,
      ipadAccessory: ipadSnap,
      readerChromeVisible: readerChromeVisible,
      readerTopBar: readerTopSnap,
      readerBottomBar: readerBottomSnap,
      readerSheetVisible: readerSheetVisible,
      readerZeroGlassEnforced: readerZeroGlassOk
    )
  }

  private static func normalizeMode(_ mode: String) -> String {
    switch mode {
    case "home", "details", "flashcards", "settings", "reader":
      return mode
    default:
      return "home"
    }
  }
}
