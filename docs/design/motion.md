# Motion spec

Current. Read this before you add or change an animation, a transition, or the
way something appears or leaves. All four motion timing layers — core CSS
tokens, GPU-compositor overlay primitives, critically-damped spring physics, and
reader/route CSS durations — have one source of truth in `MOTION_TOKENS` /
`MOTION_CSS_VARS` (`src/components/motion.ts`), mirrored 1:1 into `:root` in
`src/index.css` and locked by `tests/motion-tokens.test.ts`. The token table
below is generated from `src/index.css`.

`npm run check:design` fails a PR that writes a duration or a curve by hand
(`duration-300`, `transition: opacity 0.2s ease`, `{ duration: 250 }`); use a
token, a helper from `src/components/motion.ts`, or one of the classes below.

## Temperament

灵动, settled with maple on 2026-12-01: things that grow out of something arrive
on a spring that goes about 4% past the end and back; long moves settle without
overshoot; exits are short and plain. Hover and press answer at once.

- **Arrive with a little life, leave quietly.** An exit is shorter than its
  entrance, never overshoots, and only has to not be a cut: the reader has
  already moved on.
- **Decisive where the hand is.** Dragging and docking land the frame the
  pointer lets go, with nothing left to settle.
- **One reward bounce.** A small confirmation (a copy that worked, a word saved)
  may use the strong spring once (`.motion-check-pop`). Nowhere else.
- **No motion switch in settings.** The app follows the system's «reduce
  motion»: every class and JS/native animation below falls back to a short fade
  or cuts cleanly.
- The same temperament and token set on macOS, Windows, iPhone and Android;
  high-frequency touch and iPhone gestures run on the compositor or native UIKit
  where the platform provides a native 60/120 Hz path.

## Durations

Five core lengths. Pick by what is moving, not by how it feels on one screen.

| Token | For |
| --- | --- |
| `--motion-instant` | Hover and press feedback; a crossfade between a placeholder and what replaces it. |
| `--motion-exit` | Anything leaving. |
| `--motion-fast` | Anything anchored to a click: menus, cards, segmented controls, switches. |
| `--motion-base` | Things that move a distance: dialogs, toasts, panels. |
| `--motion-travel` | Crossing screens: a page change, a cover growing into the reader, a card docking into a panel. |

In JavaScript (`src/components/motion.ts`):

- **CSS tokens:** `motionDuration("fast")`, `motionEasing("spring-bouncy")`, and
  `readCssDurationMs` for reader/route variables (`--page-turn*`,
  `--book-close-duration`, `--reader-panel-*`).
- **GPU-compositor overlays:** `COMPOSITOR_TIMING` (dialog 195/135ms, scrim
  180/130ms, popover 185/130ms, toast 195/135ms, sheet 210/140ms, indicator
  200ms) and `COMPOSITOR_CURVES` (`enter`: `cubic-bezier(0.22, 1, 0.36, 1)`,
  `exit`: `cubic-bezier(0.32, 0, 0.67, 0)`, `linear`), run via
  `animateCompositor` and `usePresenceMotion` (`src/components/presence.tsx`).
- **Critically-damped springs (`ζ = 1.0`):** `SPRING_TOKENS` (`snappyOmega`:
  28 rad/s for phone swipe, `SettingsModal`, and `BottomSheet` enter/detents;
  `sheetExitOmega`: 36 rad/s for faster zero-overshoot sheet exits;
  `drawerOpenOmega`: 18 / `drawerCloseOmega`: 22 rad/s), sampled into Web
  Animations keyframes via `runCompositorSpring`
  (`src/components/compositor-spring.ts`).

Check `prefersReducedMotion()` before running an `Element.animate`.

## Curves

| Token | For |
| --- | --- |
| `--spring-bouncy` | Things that grow out of something: menus, cards, dialogs, a selection sliding, a switch. |
| `--spring-smooth` | Long moves: a page change, a panel, a page turn. No overshoot. |
| `--ease-out-soft` | Entrances on a plain curve. |
| `--ease-in-out-soft` | Anything that runs both ways and must look the same each way (a collapse, a crossfade). |
| `--ease-exit` | Exits. |
| `linear` | Opacity alone (a scrim, a fade), and between sampled spring keyframes. |

Only the pre-existing `@supports (transition-timing-function: linear(0, 1))`
block in `src/index.css` overrides `--spring-smooth` and `--spring-bouncy` with
CSS `linear()`, keeping the nearest `cubic-bezier` fallbacks in `:root` (macOS
12). **Do not introduce new CSS `linear()` curves:** iOS 18 WebKit does not
compositor-accelerate `linear()` easings (WebKit bug 281429) and falls back to
the main thread (`tests/motion-tokens.test.ts` guards against new ones). JS
tokens and `COMPOSITOR_CURVES` stay on `cubic-bezier(...)` / `linear`, and
interactive springs sample `stepAnalyticalSpring` into WAAPI keyframes with
plain `linear` interpolation between samples.

<!-- generated: tokens-motion -->
| Token | Value (springs: the fallback for engines without `linear()`) |
| --- | --- |
| `--motion-instant` | `100ms` |
| `--motion-exit` | `150ms` |
| `--motion-fast` | `280ms` |
| `--motion-base` | `360ms` |
| `--motion-travel` | `440ms` |
| `--ease-out-soft` | `cubic-bezier(0.16, 1, 0.3, 1)` |
| `--ease-in-out-soft` | `cubic-bezier(0.4, 0, 0.2, 1)` |
| `--ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` |
| `--spring-smooth` | `cubic-bezier(0.16, 1, 0.3, 1)` |
| `--spring-bouncy` | `cubic-bezier(0.32, 1.3, 0.6, 1)` |
| `--ease-spring` | `var(--spring-bouncy)` |
| `--ease-spring-strong` | `cubic-bezier(0.34, 1.56, 0.64, 1)` |
<!-- /generated -->

## Same kind, same motion

| What | Class / Primitive | How it moves |
| --- | --- | --- |
| Menu, dropdown, word card growing from its anchor | `OptionMenu` via `usePresenceMotion` (`popoverEnterKeyframes` / `popoverExitKeyframes`), or `.motion-pop` | Shared `OptionMenu` runs GPU-composited WAAPI (185/130ms, `transform` + `opacity` only so `.surface-menu`'s `backdrop-filter` stays static on Retina WKWebView). Standalone anchored popovers/cards wear `.motion-pop` (scales from 0.9 on `--spring-bouncy`, owner sets `transform-origin` via `anchorTransformOrigin`; `.motion-pop.surface-menu` also unblurs from 6px). |
| Dialog | `Dialog` via `usePresenceMotion` (`dialogEnterKeyframes` + `scrimEnterKeyframes`), or `.motion-dialog` / `.motion-scrim` | Shared `Dialog` runs GPU-composited WAAPI (panel 195/135ms, scrim 180/130ms). Standalone modals (`SettingsModal`, `BookOpenCard`, command palettes) use `.motion-dialog` (rises on `--spring-bouncy`) and `.motion-scrim` (fades faster so it never delays the dialog). |
| Command palette | `.motion-palette` | Opens downward from where the eye already is (`--palette-enter-duration` 300ms, exits on `--motion-exit`). |
| Toast | `Toast` via `usePresenceMotion` (`toastEnterKeyframes`), or `.motion-toast-in` / `.motion-drop-in` | Shared `Toast` runs GPU-composited WAAPI (195/135ms, rising from the bottom stack or dropping from top); direct CSS consumers wear `.motion-toast-in` / `.motion-drop-in`. |
| Reader side panel & desktop spread reflow | `.motion-panel` with `data-open`; `src/pages/reader/spread-reflow-transition.ts` | Side panels stay mounted and slide in on `--spring-smooth` (`--reader-panel-enter` 380ms) and out on `--ease-in-out-soft` (`--reader-panel-exit` 240ms). On wide desktop windows (`!isNarrow && hasWindow`), toggling left or right panels also crossfades the book spread reflow on the compositor (`animateCompositor`). |
| Reader popover (mounts) | `.motion-float` | Mounts and unmounts via `<Presence>` on `--reader-panel-enter` / `--reader-panel-exit`. |
| A row or section opening | `.motion-collapse` with `data-open` | Height from 0 to its content (grid rows), both ways alike. |
| Placeholder to content | `.motion-crossfade` with `-out` / `-in` children | Ink crossfades; the placeholder keeps the height. |
| Cards arriving one after another | `.motion-stagger-in` with `--motion-stagger-index` | First cold start only (`--stagger-duration` 260ms, `--stagger-step` 30ms). |
| Switching workspace without a view transition | `.motion-workspace` | Used on coarse pointers (where `peer` skips View Transitions in `src/components/route-motion.ts`) and on engines without View Transitions. |
| A small confirmation tick | `.motion-check-pop` | The one strong bounce (`--ease-spring-strong`). |
| A progress bar with no known end | `.motion-progress-sweep` (worn by `ProgressBar`) | A segment sweeps to the far end and back on `--ease-in-out-soft`; still, at half strength, under reduced motion. |
| A spinner | `Spinner` (`animate-spin`, linear) | Stops turning under reduced motion. |
| Streaming AI text | `.ai-ink` (from `rehypeInkReveal` in `src/components/ai-markdown/ink-reveal.ts`) | On fine pointers (desktop), each Han character or Latin word comes out of a short 4px blur over `--motion-base` (18ms stagger capped at 180ms), once, with no movement. **On coarse pointers (`@media (pointer: coarse)`), `.ai-ink` switches to `ai-ink-fade` (pure `opacity`, zero `filter: blur`)** so per-word filter passes never drop frames on mobile GPUs while keeping the wave timing. Settled spans drop `.ai-ink`, and module-level `components` prevent remounting per chunk. |
| A new block of a streaming answer | `.ai-block-in` (from `rehypeBlockReveal`) | Each paragraph, heading or list item fades up the last 4px as it starts, once; a finished answer or one from history does not move. |
| A card several AI requests fill | `AiParts` (`src/components/ai-parts/`) | Keeps each part's place and fills them in reading order; a finished part waits for the one before it 2 s at most. A place changes height once, when its part settles, and what is below glides there (`translateY`, `--motion-base`, `--ease-in-out-soft`). What lands in that room, a new part's heading too, stays hidden until the glide is mostly done. Nothing glides while the reader has scrolled the card or selected text, unless the part grew. No glide under reduced motion. |
| Bottom sheet | `BottomSheet` (`src/components/ui/BottomSheet.tsx`, `src/components/ui/bottom-sheet-drag.ts`) with `runCompositorSpring` | Entrance (`SHEET_ENTER_SPRING_OMEGA = 28 rad/s`), detent settles (`half` 55% / `full` top gap 12px, preserving release velocity via `sheetSpringVelocity`), and exit (`SHEET_EXIT_SPRING_OMEGA = 36 rad/s`, faster, zero overshoot) all share one critically-damped compositor spring driving sheet `translate3d` and scrim `opacity`. Supports both grabber drag and `scrollTop === 0` content scroll-to-dismiss handoff (`SCROLL_HANDOFF_SLOP = 6px`, O(1) pass-through while scrolled down), plus a coarse-pointer close shield to block click-through. Reduced motion snaps with no spring. |
| The page behind a work sheet | `.motion-recede` on the screen, driven by detented `BottomSheet` (`src/components/ui/sheet-recede.ts`) | Writes `--sheet-recede` (0–1) on the receding element itself (not `:root`), scales to 0.94 and rounds corners (`--radius-panel`), and follows the finger with `transition: none` under `[data-sheet-dragging]`. Disabled under reduced motion and `:root[data-glass="solid"]`. The sheet renders outside the receding box (`SheetHostContext`). |
| Phone push-page settings drawer | `PhoneDrawer` (`src/components/PhoneDrawer.tsx`, `src/components/phone-drawer-motion.ts`) with `runCompositorSpring` | Swiping right from Home pushes the Home stage right as a 0.92× rounded (`--radius-dialog`) card to reveal the Settings Desk, settling on `runCompositorSpring` (`PHONE_SPRING_OMEGA = 28 rad/s`). While dragging/settling, `:root[data-drawer-dragging="true"]` freezes background `backdrop-filter` via targeted `:is(...)` selectors (never `*`), and iOS native chrome fades the native tab/nav bar at 120 Hz. |
| A settings page pushed on a phone, and back | `SettingsModal` (`src/components/SettingsModal.tsx`) with `runCompositorSpring` | Live sibling frames (zero `cloneNode` snapshots): the new page slides in from the right while the underlying page shifts 28% left under a GPU opacity scrim (`DRAWER_DESK_SCRIM_MAX_OPACITY = 0.18`, zero `filter: brightness`), settled by `runCompositorSpring` (`PHONE_SPRING_OMEGA = 28 rad/s`). Left-edge swipe-back keeps host `touchmove` passive, places `{ passive: false }` only on a static left-edge strip (`touch-action: none`), and caches travel width (`swipeTravelRef`, zero per-frame `offsetWidth`). Nothing moves under reduced motion. |
| Content scrolling under a pinned edge | `.edge-fade-top` / `.edge-fade-bottom` (`src/index.css`) | The page colour fades to clear over the edge. On fine pointers (desktop) an 8px `backdrop-filter` blur sits under the gradient; on coarse pointers (`@media (pointer: coarse)`: Android, iPhone, iPad) the blur layer is removed and only the gradient remains, because a blur over a scrolling shelf is resampled every frame. |
| Selection moving between options | `SlidingIndicator` (`src/components/ui/SlidingIndicator.tsx`) | Used by `Segmented`, `PanelTabs`, and the rail. Sets final `width`/`height` once and animates purely on the GPU compositor via WAAPI FLIP (`translate3d` + `scale3d`, `COMPOSITOR_TIMING.indicatorMs = 200ms`, `COMPOSITOR_CURVES.enter`), smoothly retargeting mid-slide; jumps on mount, resize, and reduced motion. |
| Book open & close | `NativeBookTransitionOverlay.swift` (iPhone); `book-open-morph.ts` / `book-return-morph.ts` (touch & close); O3 View Transition (desktop open) | **iPhone (Tauri iOS):** 120 Hz native UIKit zoom-morph (`src-tauri/plugins/tauri-plugin-lantern-ios/ios/Sources/NativeBookTransitionOverlay.swift`, `src/services/native-ios-chrome/book-transition.ts`): single-sweep full-bleed open (`0.36s` expand, `0.19s` cover fade, `0.10s` handoff after first page paints) and symmetric close (`0.09s` melt + `0.36s` shrink); plain `UIView`/`CALayer` only (zero glass/blur), non-blocking and interruptible; Reduce Motion falls back to a short crossfade (`0.12s`/`0.14s`). **iPad / Android / other touch, and non-iPhone closes:** pure WAAPI GPU-compositor cover flight (`src/utils/book-open-morph.ts`, `src/utils/book-return-morph.ts`, `--book-close-duration: 340ms`) with `:root[data-book-morph="true"]` freezing background `backdrop-filter` via targeted `:is(...)` selectors. **Desktop open:** O3 View Transition (`--motion-fast` 280ms, `--spring-smooth`, `src/utils/route-history.ts`). Under reduced motion, non-iPhone book open/close cuts immediately (`shouldSkipRouteTransition`). |
| Page turns in the reader | Native CSS `scroll-snap` (iPhone default), `foliate-paginator` GPU compositor, `.reader-page-*` / `--page-turn*` fallback | **iPhone (default):** reflowable EPUB enables native CSS `scroll-snap` pagination (`src/pages/reader/useFoliateView.ts`, `public/foliate-js/LANTERN.md`) so WebKit/UIKit's UI-process scroll view drives horizontal drag and momentum at the display's native 60/120 Hz refresh rate with zero per-frame JS drag work; iPhone pickers offer `slide` (default, `scroll-snap`) and `curl`, with automatic fallback for `curl`, scrolled flow, vertical/RTL, reduced motion, and fixed-layout books. **Desktop / iPad / Android:** `foliate-paginator` runs `cover` (280ms default), `slide` (300ms), `curl` (340ms), and `light` (180ms) on the GPU compositor with `{ passive: true }` touch listeners, declarative `touch-action`, and integer-pixel stride lock (no View Transition snapshots). **PDF / TXT fallback:** `src/components/page-turn-transition.ts` uses `.reader-page-*` CSS classes (`--page-turn` 300ms, `--page-turn-cover` 280ms, `--page-turn-light` 180ms; TXT `slide` uses native smooth scroll); cuts immediately under reduced motion. |
| Touch press & haptics | `@media (pointer: coarse)` `:active` (`src/index.css`), `data-haptic` (`src/services/haptics.ts`) | Pressable controls scale to `0.96` on `:active`, excluding `[data-press="none"]` and `[data-book-cover]` so shelf scrolling never flinches covers (disabled under reduced motion). Markup haptics fire on committed `click`, never `pointerdown`. |

<!-- map: src/index.css (classes:motion-) -->
| Class | What it is |
| --- | --- |
| `.motion-check-pop` | A tick snapping into place (the strong spring). |
| `.motion-collapse` | Height from 0 to the content and back. |
| `.motion-crossfade` | The container of a placeholder-to-content crossfade. |
| `.motion-crossfade-in` | The arriving layer of a crossfade. |
| `.motion-crossfade-out` | The leaving layer of a crossfade. |
| `.motion-dialog` | A dialog's panel arriving and leaving. |
| `.motion-drop-in` | Something dropping in from the top. |
| `.motion-float` | A reader popover that mounts and unmounts. |
| `.motion-palette` | The command palette. |
| `.motion-panel` | A reader side panel sliding on `data-open`. |
| `.motion-pop` | A popover growing out of its anchor. |
| `.motion-progress-sweep` | An indeterminate progress bar's segment sweeping back and forth. |
| `.motion-recede` | The screen scaling back and rounding corners behind a detented `BottomSheet`. |
| `.motion-scrim` | A dialog's backdrop fading. |
| `.motion-stagger-in` | Cards arriving one after another. |
| `.motion-toast-in` | A toast rising from the edge. |
| `.motion-workspace` | A workspace page arriving without a view transition. |
<!-- /map -->

## Rules

1. **Move `transform`, `opacity` and `filter` only — and drop `filter` on mobile
   hot paths.** Never animate width, height, top or left (the one exception is
   `.motion-collapse`, which animates grid rows because `height: auto` cannot be
   animated). On `pointer: coarse` and compositor-critical overlays, stick to
   `transform` and `opacity` only (no per-frame `filter: blur()` or
   `backdrop-filter` interpolation). When freezing background glass during drags
   or morphs (`data-drawer-dragging`, `data-book-morph`), use targeted `:is(...)`
   class selectors — never a universal `*` selector.
2. **Entrances fill `backwards`, never `both`.** A filled transform leaves the
   element composited, which traps `position: fixed` children (a drag preview
   once flew off inside the settings dialog). Exits fill `forwards`.
3. **Leaving goes through presence.** A layer that unmounts is wrapped in
   `<Presence>` / `usePresence` or portaled with `presencePortal`
   (`src/components/presence.tsx`), which keeps it mounted under
   `data-presence="closing"` until its CSS or WAAPI (`usePresenceMotion`) exit
   ends. Do not hand-roll a `setTimeout` before unmount.
4. **Never block input.** A click during an animation acts on what is there; an
   exit does not hold the next screen back.
5. **Reduced motion.** Every new class, WAAPI animation, or native transition
   gets its `prefers-reduced-motion` fallback: a short fade or an instant cut.
6. **No literal times, curves, or new CSS `linear()` springs.** A new kind of
   motion gets a class or helper here (and a row in the table) or reuses one. A
   new duration or curve is a design decision: ask maple with a before/after
   recording first (see «A style the spec does not cover» in [ui.md](ui.md)).
   Interactive springs run on sampled WAAPI keyframes (`runCompositorSpring`),
   never new CSS `linear()` functions (`tests/motion-tokens.test.ts`).
7. **Do not fight a transform.** An element already positioned with `transform`
   (for example centred with `-translate-x-1/2`) wears the animation on a
   wrapper.

`src/index.css` has zero bare duration or curve literals (verified by
`tests/motion-tokens.test.ts`); every CSS motion custom property is registered
1:1 in `MOTION_CSS_VARS` (`src/components/motion.ts`). Only a small, shrinking
set of older TypeScript/TSX call sites remains in
`scripts/design-baseline.json` (`motion-duration` and `motion-easing`).
