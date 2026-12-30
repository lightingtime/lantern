// 120 Hz three-track native gesture bridge (`drawer` / `edgeBack` / `settingsSwipe`).
//
// - Drag phase: passive `UIPanGestureRecognizer` attached to `WKWebView`
//   (`cancelsTouchesInView = false`, simultaneous = true) reads UIKit touch
//   coordinates at 120 Hz with 0 per-frame Tauri IPC and updates target CALayers
//   under `CATransaction.setDisableActions(true)`.
// - Settle phase: JS posts 1 main-thread `webkit.messageHandlers.lanternDrawer`
//   message; Swift samples the exact critically damped spring formula from
//   `src/components/compositor-spring.ts` at 1/120 s (<= 40 keyframes) and
//   submits `CAKeyframeAnimation` to Core Animation's Render Server.
// - Mid-flight catch: a new `lock` freezes `layer.presentation()` and cancels
//   the running spring seamlessly.
// - Reader guard: completely disabled while `chromeMode == .reader`.

import QuartzCore
import UIKit
import WebKit

public enum GestureChannel: String {
  case drawer
  case edgeBack
  case settingsSwipe
}

/// Target layers for the N8 Settings nav bar 120 Hz title crossfade.
@MainActor
public final class SettingsSwipeTargets {
  public weak var containerView: UIView?
  public weak var currentTitleView: UIView?
  public weak var previousTitleView: UIView?
  public weak var closeButtonView: UIView?
  public var showCloseOnCurrent: Bool = false
  public var showCloseOnPrevious: Bool = false
  public var isFromDrawerFirstLevel: Bool = false

  public init() {}
}

/// Weak trampoline so `WKUserContentController` never retains `DrawerGestureBridge`.
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
  weak var target: DrawerGestureBridge?

  init(target: DrawerGestureBridge) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    Task { @MainActor in
      self.target?.handleScriptMessage(message.body)
    }
  }
}

private final class PassiveDrawerPanRecognizer: UIPanGestureRecognizer {
  override init(target: Any?, action: Selector?) {
    super.init(target: target, action: action)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    maximumNumberOfTouches = 1
  }
}

@MainActor
public final class DrawerGestureBridge: NSObject, UIGestureRecognizerDelegate {
  public static let messageHandlerName = "lanternDrawer"

  private static let localEdgeWidth: CGFloat = 20.0
  private static let swipeSlop: CGFloat = 8.0
  private static let horizontalDominance: CGFloat = 1.2
  private static let defaultOmega: Double = 28.0
  private static let sampleStepSec: Double = 1.0 / 120.0
  private static let maxKeyframes: Int = 40
  private static let maxSpringSteps: Int = 240
  private static let springPosEps: Double = 0.0008
  private static let springVelEps: Double = 0.01
  private static let springMaxVel: Double = 24.0
  private static let settingsTitleShiftPt: CGFloat = 16.0

  private weak var coordinator: NativeChromeCoordinator?
  private weak var webview: WKWebView?
  private var panRecognizer: PassiveDrawerPanRecognizer?
  private var isMessageHandlerInstalled = false

  // Registered native views driven at 120 Hz by each channel.
  private var drawerFadeViews: [WeakViewBox] = []
  private var edgeBackFadeViews: [WeakViewBox] = []
  public let settingsTargets = SettingsSwipeTargets()

  // Live gesture state.
  public private(set) var isEnabled: Bool = true
  public private(set) var isDrawerOpen: Bool = false
  private var armedChannel: GestureChannel?
  private var armBase: Double = 0
  private var armOriginX: CGFloat = 0
  private var armTravel: CGFloat = 320
  private var localPendingEdgeStart: CGPoint?
  private var currentProgress: [GestureChannel: Double] = [
    .drawer: 0,
    .edgeBack: 0,
    .settingsSwipe: 0,
  ]

  public override init() {
    super.init()
  }

  public func attach(webview: WKWebView, coordinator: NativeChromeCoordinator) {
    detach()
    self.webview = webview
    self.coordinator = coordinator

    let handler = WeakScriptMessageHandler(target: self)
    webview.configuration.userContentController.removeScriptMessageHandler(
      forName: Self.messageHandlerName
    )
    webview.configuration.userContentController.add(handler, name: Self.messageHandlerName)
    isMessageHandlerInstalled = true

    let pan = PassiveDrawerPanRecognizer(target: self, action: #selector(handlePan(_:)))
    pan.delegate = self
    webview.addGestureRecognizer(pan)
    panRecognizer = pan
  }

  public func detach() {
    if let webview = webview {
      if isMessageHandlerInstalled {
        webview.configuration.userContentController.removeScriptMessageHandler(
          forName: Self.messageHandlerName
        )
        isMessageHandlerInstalled = false
      }
      if let pan = panRecognizer {
        webview.removeGestureRecognizer(pan)
      }
    }
    panRecognizer = nil
    armedChannel = nil
    localPendingEdgeStart = nil
  }

  /// Hard on/off switch: disabled in `/reader/*` mode.
  public func setEnabled(_ enabled: Bool) {
    isEnabled = enabled
    panRecognizer?.isEnabled = enabled
    if !enabled {
      armedChannel = nil
      localPendingEdgeStart = nil
      cancelAnimations(for: .drawer)
      cancelAnimations(for: .edgeBack)
      cancelAnimations(for: .settingsSwipe)
    }
  }

  // MARK: - Target Registration (for N2 / N4 / N5 / N8)

  public func registerDrawerFadeView(_ view: UIView) {
    pruneWeakBoxes(&drawerFadeViews)
    if !drawerFadeViews.contains(where: { $0.view === view }) {
      drawerFadeViews.append(WeakViewBox(view))
    }
  }

  public func registerEdgeBackFadeView(_ view: UIView) {
    pruneWeakBoxes(&edgeBackFadeViews)
    if !edgeBackFadeViews.contains(where: { $0.view === view }) {
      edgeBackFadeViews.append(WeakViewBox(view))
    }
  }

  // MARK: - UIGestureRecognizerDelegate

  nonisolated public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    return true
  }

  // MARK: - 120 Hz Passive Pan Sampling

  @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
    guard isEnabled, let webview = webview else { return }
    let location = recognizer.location(in: webview)

    switch recognizer.state {
    case .began:
      localPendingEdgeStart = nil
      // 0 ms local left-edge arming for closed Home drawer without blocking
      // horizontal scroll strips or web overlays.
      if armedChannel == nil,
        coordinator?.canLocallyArmDrawer == true,
        !isDrawerOpen,
        location.x <= Self.localEdgeWidth
      {
        localPendingEdgeStart = location
      }

    case .changed:
      if armedChannel == nil, let start = localPendingEdgeStart {
        let dx = location.x - start.x
        let dy = location.y - start.y
        let absDx = abs(dx)
        let absDy = abs(dy)
        if absDx >= Self.swipeSlop && dx > 0 && absDx > absDy * Self.horizontalDominance {
          localPendingEdgeStart = nil
          let travel = max(1.0, webview.bounds.width * 0.85)
          arm(channel: .drawer, base: 0, originX: location.x, travel: travel)
        } else if absDy >= Self.swipeSlop && absDy > absDx * 1.15 {
          localPendingEdgeStart = nil
        }
      }

      if let channel = armedChannel {
        let delta = (location.x - armOriginX) / max(1.0, armTravel)
        let progress = Self.clampUnit(armBase + Double(delta))
        applyDirectProgress(progress, for: channel)
      }

    case .ended, .cancelled, .failed:
      localPendingEdgeStart = nil
      armedChannel = nil

    default:
      break
    }
  }

  // MARK: - Main-Thread WKScriptMessageHandler Protocol

  public func handleScriptMessage(_ body: Any) {
    guard isEnabled, let dict = body as? [String: Any] else { return }
    guard let type = dict["t"] as? String else { return }
    let channelRaw = (dict["channel"] as? String) ?? GestureChannel.drawer.rawValue
    guard let channel = GestureChannel(rawValue: channelRaw) else { return }

    switch type {
    case "lock":
      let base = (dict["base"] as? NSNumber)?.doubleValue ?? currentProgress[channel] ?? 0
      let originX = CGFloat((dict["originX"] as? NSNumber)?.doubleValue ?? 0)
      let travel = CGFloat((dict["travel"] as? NSNumber)?.doubleValue ?? Double(webview?.bounds.width ?? 320))
      arm(channel: channel, base: base, originX: originX, travel: max(1.0, travel))

    case "progress":
      // Synthetic PointerEvent fallback when no real UIKit touch is active.
      let value = Self.clampUnit((dict["value"] as? NSNumber)?.doubleValue ?? 0)
      cancelAnimations(for: channel)
      applyDirectProgress(value, for: channel)

    case "settle":
      let from = Self.clampUnit((dict["from"] as? NSNumber)?.doubleValue ?? currentProgress[channel] ?? 0)
      let to = Self.clampUnit((dict["to"] as? NSNumber)?.doubleValue ?? 0)
      let velocity = (dict["velocity"] as? NSNumber)?.doubleValue ?? 0
      let omega = (dict["omega"] as? NSNumber)?.doubleValue ?? Self.defaultOmega
      let reducedMotion = (dict["reducedMotion"] as? Bool) ?? UIAccessibility.isReduceMotionEnabled
      armedChannel = nil
      localPendingEdgeStart = nil
      settleSpring(channel: channel, from: from, to: to, velocity: velocity, omega: omega, reducedMotion: reducedMotion)

    case "cancel":
      let to = Self.clampUnit((dict["to"] as? NSNumber)?.doubleValue ?? 0)
      armedChannel = nil
      localPendingEdgeStart = nil
      cancelAnimations(for: channel)
      applyDirectProgress(to, for: channel)

    case "state":
      if channel == .drawer, let open = dict["open"] as? Bool {
        isDrawerOpen = open
        if armedChannel == nil {
          cancelAnimations(for: .drawer)
          applyDirectProgress(open ? 1.0 : 0.0, for: .drawer)
        }
      }

    default:
      break
    }
  }

  private func arm(channel: GestureChannel, base: Double, originX: CGFloat, travel: CGFloat) {
    // Mid-flight catch: freeze live presentation layer values and remove old springs.
    freezePresentationAndCancel(for: channel)
    armedChannel = channel
    armBase = Self.clampUnit(base)
    armOriginX = originX
    armTravel = max(1.0, travel)
    applyDirectProgress(armBase, for: channel)
  }

  // MARK: - Curve Evaluation & Direct Layer Writes

  public static func drawerFadeAlpha(for fraction: Double) -> CGFloat {
    let t = clampUnit(fraction / 0.30)
    let smooth = t * t * (3.0 - 2.0 * t)
    return CGFloat(1.0 - smooth)
  }

  public static func edgeBackFadeAlpha(for fraction: Double) -> CGFloat {
    let t = clampUnit(fraction / 0.35)
    let smooth = t * t * (3.0 - 2.0 * t)
    return CGFloat(1.0 - smooth)
  }

  private func applyDirectProgress(_ fraction: Double, for channel: GestureChannel) {
    let f = Self.clampUnit(fraction)
    currentProgress[channel] = f

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }

    switch channel {
    case .drawer:
      pruneWeakBoxes(&drawerFadeViews)
      let alpha = Self.drawerFadeAlpha(for: f)
      let interactive = f <= 0.02
      for box in drawerFadeViews {
        guard let view = box.view else { continue }
        view.layer.opacity = Float(alpha)
        view.isUserInteractionEnabled = interactive
      }

    case .edgeBack:
      pruneWeakBoxes(&edgeBackFadeViews)
      let alpha = Self.edgeBackFadeAlpha(for: f)
      let interactive = f <= 0.02
      for box in edgeBackFadeViews {
        // The Home bar is on both tracks. A mode change resets this one (back from
        // a settings page), and must not bring the bar back over an open drawer.
        guard let view = box.view, !isHeldByOpenDrawer(view) else { continue }
        view.layer.opacity = Float(alpha)
        view.isUserInteractionEnabled = interactive
      }

    case .settingsSwipe:
      applySettingsSwipeFrame(f)
    }
  }

  private func isHeldByOpenDrawer(_ view: UIView) -> Bool {
    isDrawerOpen && drawerFadeViews.contains { $0.view === view }
  }

  private func applySettingsSwipeFrame(_ fraction: Double) {
    let f = Self.clampUnit(fraction)
    if settingsTargets.isFromDrawerFirstLevel {
      let alpha = Self.edgeBackFadeAlpha(for: f)
      settingsTargets.containerView?.layer.opacity = Float(alpha)
      settingsTargets.containerView?.isUserInteractionEnabled = f <= 0.02
      return
    }

    settingsTargets.containerView?.layer.opacity = 1.0
    settingsTargets.containerView?.isUserInteractionEnabled = true

    if let current = settingsTargets.currentTitleView {
      current.layer.opacity = Float(1.0 - f)
      current.layer.transform = CATransform3DMakeTranslation(CGFloat(f) * Self.settingsTitleShiftPt, 0, 0)
    }
    if let previous = settingsTargets.previousTitleView {
      previous.layer.opacity = Float(f)
      previous.layer.transform = CATransform3DMakeTranslation(CGFloat(f - 1.0) * Self.settingsTitleShiftPt, 0, 0)
    }
    if let closeBtn = settingsTargets.closeButtonView {
      let startOpacity = settingsTargets.showCloseOnCurrent ? 1.0 : 0.0
      let endOpacity = settingsTargets.showCloseOnPrevious ? 1.0 : 0.0
      closeBtn.layer.opacity = Float(startOpacity + (endOpacity - startOpacity) * f)
    }
  }

  // MARK: - 120 Hz Render-Server Spring Settle

  private func settleSpring(
    channel: GestureChannel,
    from: Double,
    to: Double,
    velocity: Double,
    omega: Double,
    reducedMotion: Bool
  ) {
    cancelAnimations(for: channel)
    let sampled = reducedMotion ? nil : Self.sampleSpring(from: from, to: to, velocityPerSec: velocity, omega: omega)

    guard let sampled = sampled, sampled.duration > 0 else {
      applyDirectProgress(to, for: channel)
      return
    }

    let keyTimes = sampled.offsets.map { NSNumber(value: $0) }
    let animKey = "lantern.spring.\(channel.rawValue)"

    switch channel {
    case .drawer:
      pruneWeakBoxes(&drawerFadeViews)
      let values = sampled.positions.map { NSNumber(value: Double(Self.drawerFadeAlpha(for: $0))) }
      let finalAlpha = Self.drawerFadeAlpha(for: to)
      for box in drawerFadeViews {
        guard let view = box.view else { continue }
        let anim = Self.makeKeyframeAnimation(keyPath: "opacity", values: values, keyTimes: keyTimes, duration: sampled.duration)
        view.layer.opacity = Float(finalAlpha)
        view.isUserInteractionEnabled = to <= 0.02
        view.layer.add(anim, forKey: animKey)
      }

    case .edgeBack:
      pruneWeakBoxes(&edgeBackFadeViews)
      let values = sampled.positions.map { NSNumber(value: Double(Self.edgeBackFadeAlpha(for: $0))) }
      let finalAlpha = Self.edgeBackFadeAlpha(for: to)
      for box in edgeBackFadeViews {
        guard let view = box.view else { continue }
        let anim = Self.makeKeyframeAnimation(keyPath: "opacity", values: values, keyTimes: keyTimes, duration: sampled.duration)
        view.layer.opacity = Float(finalAlpha)
        view.isUserInteractionEnabled = to <= 0.02
        view.layer.add(anim, forKey: animKey)
      }

    case .settingsSwipe:
      if settingsTargets.isFromDrawerFirstLevel {
        if let container = settingsTargets.containerView {
          let values = sampled.positions.map { NSNumber(value: Double(Self.edgeBackFadeAlpha(for: $0))) }
          let anim = Self.makeKeyframeAnimation(keyPath: "opacity", values: values, keyTimes: keyTimes, duration: sampled.duration)
          container.layer.opacity = Float(Self.edgeBackFadeAlpha(for: to))
          container.isUserInteractionEnabled = to <= 0.02
          container.layer.add(anim, forKey: animKey)
        }
      } else {
        if let current = settingsTargets.currentTitleView {
          let opValues = sampled.positions.map { NSNumber(value: 1.0 - $0) }
          let txValues = sampled.positions.map { NSNumber(value: $0 * Double(Self.settingsTitleShiftPt)) }
          current.layer.opacity = Float(1.0 - to)
          current.layer.transform = CATransform3DMakeTranslation(CGFloat(to) * Self.settingsTitleShiftPt, 0, 0)
          current.layer.add(Self.makeKeyframeAnimation(keyPath: "opacity", values: opValues, keyTimes: keyTimes, duration: sampled.duration), forKey: animKey + ".op")
          current.layer.add(Self.makeKeyframeAnimation(keyPath: "transform.translation.x", values: txValues, keyTimes: keyTimes, duration: sampled.duration), forKey: animKey + ".tx")
        }
        if let previous = settingsTargets.previousTitleView {
          let opValues = sampled.positions.map { NSNumber(value: $0) }
          let txValues = sampled.positions.map { NSNumber(value: ($0 - 1.0) * Double(Self.settingsTitleShiftPt)) }
          previous.layer.opacity = Float(to)
          previous.layer.transform = CATransform3DMakeTranslation(CGFloat(to - 1.0) * Self.settingsTitleShiftPt, 0, 0)
          previous.layer.add(Self.makeKeyframeAnimation(keyPath: "opacity", values: opValues, keyTimes: keyTimes, duration: sampled.duration), forKey: animKey + ".op")
          previous.layer.add(Self.makeKeyframeAnimation(keyPath: "transform.translation.x", values: txValues, keyTimes: keyTimes, duration: sampled.duration), forKey: animKey + ".tx")
        }
        if let closeBtn = settingsTargets.closeButtonView {
          let startOpacity = settingsTargets.showCloseOnCurrent ? 1.0 : 0.0
          let endOpacity = settingsTargets.showCloseOnPrevious ? 1.0 : 0.0
          let values = sampled.positions.map { NSNumber(value: startOpacity + (endOpacity - startOpacity) * $0) }
          closeBtn.layer.opacity = Float(startOpacity + (endOpacity - startOpacity) * to)
          closeBtn.layer.add(Self.makeKeyframeAnimation(keyPath: "opacity", values: values, keyTimes: keyTimes, duration: sampled.duration), forKey: animKey + ".close")
        }
      }
    }

    currentProgress[channel] = to
  }

  private func freezePresentationAndCancel(for channel: GestureChannel) {
    let views: [UIView]
    switch channel {
    case .drawer:
      pruneWeakBoxes(&drawerFadeViews)
      views = drawerFadeViews.compactMap(\.view)
    case .edgeBack:
      pruneWeakBoxes(&edgeBackFadeViews)
      views = edgeBackFadeViews.compactMap(\.view)
    case .settingsSwipe:
      views = [
        settingsTargets.containerView,
        settingsTargets.currentTitleView,
        settingsTargets.previousTitleView,
        settingsTargets.closeButtonView,
      ].compactMap { $0 }
    }

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for view in views {
      if let presentation = view.layer.presentation() {
        view.layer.opacity = presentation.opacity
        view.layer.transform = presentation.transform
      }
    }
    CATransaction.commit()
    cancelAnimations(for: channel)
  }

  private func cancelAnimations(for channel: GestureChannel) {
    let prefix = "lantern.spring.\(channel.rawValue)"
    let layers: [CALayer]
    switch channel {
    case .drawer:
      layers = drawerFadeViews.compactMap { $0.view?.layer }
    case .edgeBack:
      layers = edgeBackFadeViews.compactMap { $0.view?.layer }
    case .settingsSwipe:
      layers = [
        settingsTargets.containerView?.layer,
        settingsTargets.currentTitleView?.layer,
        settingsTargets.previousTitleView?.layer,
        settingsTargets.closeButtonView?.layer,
      ].compactMap { $0 }
    }
    for layer in layers {
      for key in layer.animationKeys() ?? [] where key.hasPrefix(prefix) {
        layer.removeAnimation(forKey: key)
      }
    }
  }

  // MARK: - Analytical Critically-Damped Spring Sampler (mirrors compositor-spring.ts)

  private struct SampledSpring {
    let offsets: [Double]
    let positions: [Double]
    let duration: CFTimeInterval
  }

  private static func sampleSpring(
    from: Double,
    to: Double,
    velocityPerSec: Double,
    omega: Double
  ) -> SampledSpring {
    let goal = clampUnit(to)
    var position = clampUnit(from)
    var velocity = velocityPerSec.isFinite
      ? max(-springMaxVel, min(springMaxVel, velocityPerSec))
      : 0.0
    let w = omega.isFinite && omega > 0 ? omega : defaultOmega

    var rawPositions: [Double] = [position]
    var settled = false

    for _ in 0..<maxSpringSteps {
      let d0 = position - goal
      if abs(d0) <= springPosEps && abs(velocity) <= springVelEps {
        settled = true
        break
      }
      let dt = sampleStepSec
      let decay = exp(-w * dt)
      let c2 = velocity + w * d0
      let rawPos = goal + decay * (d0 + c2 * dt)
      let nextVel = decay * (velocity - w * c2 * dt)

      let hitBound =
        (goal == 1.0 && rawPos >= 1.0 - springPosEps && nextVel >= 0)
        || (goal == 0.0 && rawPos <= springPosEps && nextVel <= 0)
      let nearRest = abs(rawPos - goal) <= springPosEps && abs(nextVel) <= springVelEps
      if hitBound || nearRest {
        settled = true
        break
      }
      position = clampUnit(rawPos)
      velocity = nextVel
      rawPositions.append(position)
    }

    if rawPositions.count == 1 && settled {
      return SampledSpring(offsets: [0, 1], positions: [goal, goal], duration: 0)
    }
    rawPositions.append(goal)

    let steps = rawPositions.count - 1
    let count = max(2, min(maxKeyframes, rawPositions.count))
    var offsets: [Double] = []
    var positions: [Double] = []
    offsets.reserveCapacity(count)
    positions.reserveCapacity(count)

    for i in 0..<count {
      let index = (i == count - 1) ? steps : Int((Double(i * steps) / Double(count - 1)).rounded())
      offsets.append(Double(index) / Double(steps))
      positions.append(rawPositions[index])
    }
    return SampledSpring(
      offsets: offsets,
      positions: positions,
      duration: Double(steps) * sampleStepSec
    )
  }

  private static func makeKeyframeAnimation(
    keyPath: String,
    values: [NSNumber],
    keyTimes: [NSNumber],
    duration: CFTimeInterval
  ) -> CAKeyframeAnimation {
    let anim = CAKeyframeAnimation(keyPath: keyPath)
    anim.values = values
    anim.keyTimes = keyTimes
    anim.duration = duration
    anim.calculationMode = .linear
    anim.isRemovedOnCompletion = true
    if #available(iOS 15.0, *) {
      anim.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
    }
    return anim
  }

  private static func clampUnit(_ value: Double) -> Double {
    guard value.isFinite else { return 0 }
    return min(1.0, max(0.0, value))
  }

  private func pruneWeakBoxes(_ boxes: inout [WeakViewBox]) {
    boxes.removeAll { $0.view == nil }
  }
}

private final class WeakViewBox {
  weak var view: UIView?
  init(_ view: UIView) { self.view = view }
}
