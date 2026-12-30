# Lantern vendored Foliate.js

This directory is a vendored copy of Foliate.js used by Lantern's reader. It was
converted from the `KlaraGraff/foliate-js` commit
`112eb278e4fc04f48f494dd71b213b2536bf4062` on 2026-07-17 so a Lantern checkout
does not require a Git submodule.

The original project remains MIT-licensed; see `LICENSE`. This copy includes
Lantern's iframe-load reliability fixes formerly maintained on
`lantern/iframe-load-timeout`. Make future reader-engine updates directly in
this directory and commit them with the Lantern change that requires them.

## Reader compatibility assets

Lantern supports the Safari 15 WKWebView shipped with macOS 12. Keep these
local compatibility paths when updating Foliate or its dependencies:

- `rollup/zip.js` uses zip.js's `zip-core-native.js`. It prefers platform
  Compression Streams and falls back to zip.js's pure-JavaScript streaming
  DEFLATE codec when `deflate-raw` is unavailable.
- `epub.js` uses local `groupByObject` and `groupByMap` helpers instead of the
  Safari 17.4 `Object.groupBy` and `Map.groupBy` APIs.
- PDF.js modern and legacy main/worker files must come from the same locked
  `pdfjs-dist` version. `pdf-compat.js` capability-selects a matched pair before
  importing either build; never add a static import of the modern module.
- PDF.js 5.5.207's official legacy files still contain a class static block and
  expect `structuredClone`. The Rollup copy step lowers the static block, and
  `pdf-compat.js` installs a legacy-only synchronous clone fallback before
  import. Revalidate both requirements when updating PDF.js.
- Do not ship legacy PDF.js source maps or duplicate CMaps, standard fonts, or
  CSS under the legacy directory.

Regenerate vendored assets after changing the nested dependency lockfile or
Rollup inputs:

```bash
npm --prefix public/foliate-js ci
npm --prefix public/foliate-js run build
```

The root `npm run build` then transpiles copied Reader `.js` files for Safari
15 and runs `scripts/check-reader-compat.mjs`. Commit source and generated
vendor changes together, and keep the compatibility tests green.

## Live Ranges

Every `Range` a document still holds is updated by the browser on each DOM
change until the Range is garbage-collected, so code that runs on every page
turn or repaint must not leave Ranges behind. `paginator.js`'s
`getVisibleRange` measures with two scratch Ranges and returns a new one;
keep it that way when updating Foliate. Lantern's own word marks follow the
same rule (`src/components/reader-interaction.ts`), and the reader's
performance probe counts Ranges per lookup and per page turn.

## Overlay after Lantern's word layers

Word marks and glosses wrap words in elements of the section document. Two
things in the overlay go stale when they do, and `Overlayer#repair` (called by
the reader once per paint, after its last write, only when a layer wrote) puts
both right:

- A live Range whose boundary sat in a text node that a wrapper moved collapses
  onto the wrapper's edge, and its annotation draws nothing. `view.js` hands
  `Overlayer#add` a `reanchor` callback (the annotation's CFI resolved again);
  `repair` re-resolves exactly the ranges whose text no longer matches what
  they held when added.
- A gloss that came or went changes line heights, so every annotation below it
  moved. `repair` therefore ends with `redraw`.

`redraw` measures every range before it draws any of them: measuring between
two SVG appends made each measurement lay the page out again, one layout per
annotation.

Dual-track weave keeps the original Chinese inside `[data-weave-hidden]` and
adds a sibling `[data-weave-en][data-cfi-ignore]` with real English text:
`epubcfi.js` `skipTransparent` returns `NodeFilter.FILTER_REJECT` for
`data-cfi-ignore` subtrees so CFIs never shift, and `overlayer.js`
`visibleRects` redirects rects intersecting `[data-weave-hidden]` to the
sibling `[data-weave-en]` so highlights, underlines, search boxes and hit tests
cover the visible English.

A sentence translation (`[data-sentence-gloss]`) is a block inside the sentence,
so a range over it also reports that block's box, and a paragraph wholly inside
the range reports one box around both. Where a range covers a translation,
`visibleRects` measures the text nodes one by one; otherwise a mark on the
sentence underlines the translation too.

## Relocation after a relayout

A relayout of the open section (a font, a gloss) makes the paginator scroll
back to its anchor, which used to emit `relocate` every time. When that leaves
the same text on the same page of the same section, `#afterScroll` now emits
nothing: no reading position is saved again and the reading-behaviour screen is
not closed and reopened. A relayout that does move the reader still relocates.
`view.js` passes the paginator's `reason` on in that event, so the reader can
leave the progress alone when only the layout changed. A page that goes after
the reader's keyboard selection or focus says `follow`, not `anchor`: that is
the reader moving.

`#beforeRender` also records `#container-wrap`'s rendered size and cancels any
pending `#resizeTimeout`, so `ResizeObserver`'s initial mount callback (or a
no-op resize back to the already-rendered box) does not fire a redundant
`render()` 150ms after opening a section. When a real `render()` runs while a
deferred page-turn `#afterScroll` is still queued, `render()` flushes
`#flushPendingAfterScroll()` before re-rendering so `#anchor` reflects the
newly landed page instead of bouncing back to the previous page and creating
extra live `Range`s.

## Scrolled flow across sections

Upstream's scrolled flow shows one section at a time and stops at its end: the
wheel and a finger did nothing there. `paginator.js` now joins sections end to
end. A sustained push past either end of a section (wheel 320px, touch 96px;
three times that with `chapter-join="pause"` on the renderer) calls `next()` or
`prev()`, which open the adjacent section at its top or its end. The counting
is the DOM-free `EdgePull` class, tested in `tests/paginator-edge-pull.test.ts`:
a pause of 400ms or a turn back starts it over, so a fling that merely lands on
the end does not jump on.

`#justAnchored` is a timestamp, not a flag. As a flag it waited for "the next
scroll event" to clear it; when navigation landed where the container already
was, no such event came and the reader's own first scroll was swallowed, so its
position never reached `relocate`. Now only scroll events within 600ms of the
anchoring scroll are skipped.

The scrolled container masks a 20px fade at its top and bottom edges
(`--lantern-scroll-edge-fade`) so lines are not cut mid-glyph.

## Opening the first EPUB page

`epub.js` ignores empty URLs but preserves Unicode filenames, including a
single ideographic space. Resolving an empty font
`url()` against its stylesheet would load the sheet again as a Blob and
break the paginator's CSS text transform. In `view.js`, `goToTextStart`
uses the first linear section if the guide points outside the spine and
propagates section load failures so the reader can offer Retry. A reflowable
EPUB also needs a section load before the reader reports it ready. Covered
by `tests/epub-first-page.test.ts`.

## Locations that no longer fit the book

A location made against another copy of the book (a re-conversion, another
device's file) can name a section that is still there but nodes inside it that
are not; resolving its anchor throws (`Range.setStart` on a missing node).
Upstream let that escape `#display` with the section already on screen and no
`relocate`, so a saved position opened to an error page on every try.
`anchorTarget` in `paginator.js` opens such a section at its start and fires
`stale-anchor` (`{ index, error }`) on the renderer; the reader logs it, and
the relocation that follows saves over the old position. A location whose
section is not in the file at all never reaches the renderer (its `goTo` would
do nothing and leave the page blank): the reader drops it before `init`
(`src/pages/reader/restorable-location.ts`). Both are tested in `tests/`.

## Fixed-layout pages bigger than the window

A PDF at its default fit-width zoom is usually taller than a landscape window.
Upstream centred the pages with `justify-content: center`, so a page zoomed
past the window spilled off both edges and its left part could never be
scrolled to; `fixed-layout.js` now centres them with auto inline margins on the
first and last shown page, which collapse to zero when the page overflows. A
page turn also sets where the new page opens (`#land`): at its top, or at its
bottom when the reader paged backwards, as in Acrobat and Evince. The
reader scrolls through such a page before it turns
(`src/pages/reader/fixed-layout-scroll.ts`, `src/components/wheel-page-turn.ts`).

## KF8 resources keep their MIME type

`mobi.js` made every KF8 resource Blob with `{ newType }`, which is not a Blob
option, so the Blob had no type. A browser sniffs a JPEG without one, but never
an SVG: an AZW3 read without conversion showed its title page and the
Standard Ebooks imprint logo (both SVG) as broken images. The Blob now gets
`{ type: newType }`, so CSS and fonts carry their declared types too. `KF8` is
exported only so `tests/foliate-kf8-resource-type.test.ts` can reach
`loadResourceBlob`.

## Touch drag, alignment, and page-turn profiles (P1 / P2 / 2B / P3)

In paginated mode (`animated` + `turn-style="cover" | "slide" | "curl" | "light"`),
`paginator.js` drives all four page-turn styles on the GPU compositor with zero
`document.startViewTransition` screenshots or `html2canvas` stalls:

- **P2 `cover` (default)**: 280ms critically-damped (`cubic-bezier(0.16, 1, 0.3, 1)`)
  dual-layer sheet using an inert mirrored `#cover-layer` (zero live Ranges,
  zero event listeners) sliding 1:1 with a warm-brown right-edge shadow while
  the live page underneath (isolated via `computeCoverUnderlayClip` so page N+2
  never bleeds into the right margin) eases from `-5%` / 92% brightness to
  `0%` / full; threshold 32% or flick > 0.35 px/ms. The dimming is a black
  `#cover-dim` sheet (z-index 3, under `#cover-layer`) at opacity `1 - b`,
  never a `filter` on `#container`: a filter there re-renders the whole
  multi-page strip and the chapter iframe on every drag frame, while an
  opacity runs on the compositor. On a coarse pointer the moved strip keeps
  `will-change: transform` between turns (`#clearDragTransform`), so WebKit
  does not build its layer at the first frame of a swipe (readest#4768).
- **1:1 mirror fidelity for `#cover-layer` (`syncCoverMirrorDocument`,
  `syncDocumentStyles`, `syncDocumentBody`, `serializeStyleElementCss`,
  `computeMirrorStyleFingerprint`)**: `#cover-layer`'s inert `#coverIframe`
  mirrors the full live chapter state — `<head>` `<link rel="stylesheet">` and
  `<style>` cascade order (reusing loaded `<link>` and unchanged `@font-face`
  `<style>` elements in place so fonts never flash or reload), CSSOM
  `insertRule()` rules, root `<style>` elements, `adoptedStyleSheets`, all
  `<html>`/`<body>` attributes and CSS variables, the full annotated `<body>`
  DOM (grey Chinese sentence translations, pregloss / saved-word ruby glosses,
  dual-track weave, word marks, typography stamps, image sizing, dark-media
  flags), and the SVG overlayer. A `MutationObserver` on the live document plus
  `View#onExpand` mark the mirror dirty and coalesce updates to one frame (never
  mutating mid-drag/mid-animation), and a synchronous `#syncCoverMirrorNow()`
  guard runs before frame 0 of any drag or animated turn so even silent CSSOM
  changes or same-frame mutations render with `0.00px` drift. Tested in
  `tests/fix-paginator-mirror-annotations.test.ts`.
- **P1 `slide`**: 1:1 GPU `translate3d` with a subtle `#seam-shadow`, 35%
  threshold or flick > 0.35 px/ms, velocity-matched 240–340ms release settle,
  and a single continuous 300ms curve for tap/keyboard turns (zero mid-turn pause).
- **2B `curl` (Apple Books / WeChat Read full-screen whole-sheet page curl)**:
  Spans the entire `#top` viewport (`y = 0` to `y = 100%`, full sheet width
  including safe-area top/bottom marginal bands configured via
  `--lantern-sheet-inset-top` / `--lantern-sheet-inset-bottom` and
  `setSheetMarginals()`) while reusing the inert `#cover-layer` mirror and
  integer `#lockedStride` box to drive a GPU-composited bidirectional paper
  peel at 120Hz (`computeCurlGeometry`, `computeCurlReflectionMatrix`,
  `computeCurlContentClipPath`, `computeCurlPaperPalette`, `easeOutCurl`):
  1. Stationary revealed under-page (`#view.element` isolated with
     `computeCoverUnderlayClip`) plus its printed top/bottom running marginals
     (`#curl-under-marginals`) and a full-height dynamic cast shadow
     (`#curl-under-shadow` / `#curl-under-shadow-bar`) whose width and opacity
     modulate with the peel arc and taper to `0` at both ends.
  2. Full-screen opaque top paper sheet (`#curl-sheet-top` with printed
     `#curl-top-marginals`), the 1:1 mirrored chapter content (`#cover-layer`
     clipped along the exact same fold line via `computeCurlContentClipPath`),
     and a restrained inner paper-bend crease shadow (`#curl-inner-crease` /
     `#curl-inner-crease-bar`) — all clipped along the dynamic fold line via
     non-self-intersecting convex `clip-path: polygon(...)` (with
     `-webkit-clip-path` for Safari 15). On frame 0 of any curl drag/turn,
     `Paginator` dispatches a synchronous `curl-state` event (`data-curl-active`)
     so `Reader.tsx` hides the interactive outer silent chrome in the same paint
     frame without React re-render lag or double-rendered text: on narrow phones
     both the overlaid top strip (including exact 20×20 light `ArrowLeft`/`BookOpen`
     and `AiMark` SVGs in 40×40 slots for zero frame-0 icon blink) and bottom
     readout curl with the sheet; on desktop the window toolbar stays in-flow
     above `ReaderLeftSide`/`AiPanel` while the center-column bottom footer
     overlays and curls with the sheet.
     Only one copy of the readout is ever painted. `#curl-top-marginals`
     inherits its visibility from `#curl-sheet-top` and is never set
     `visible` itself: a `visible` child of a `hidden` box still paints, and
     that left the last curl's numbers printed over the outer footer at rest
     (2026-12-13). `Reader.tsx` projects both `footerNext` and `footerPrev`
     (whole-book percentage, remaining chapter pages, and time-left modes)
     via `stepProgressForAdjacentPage` so the revealed page carries its own
     progress mid-curl in both directions. When a curl lands on another page,
     `curl-state` stays active and `#curl-under-marginals` stays up holding
     the landed page's footer (swapping `#curl-under-footer` to `footerPrev`
     on backward landings before hiding `#curl-sheet-top`) until the host
     answers the `relocate` with `setSheetMarginals` (600 ms fallback), so
     the corner never flashes back to the previous page.
  3. Curled back-face flap (`#curl-flap`) combining `#curl-flap-surface`
     (theme-derived paper stock: `#F6F2EA` warm ivory on white, warm sepia
     back-tint on sepia, subtle charcoal `#1B1C21` in dark mode so dark themes
     never flash white), `#curl-flap-bleed` (inert transparent-background
     `#curlBleedIframe` + running header/footer mirrored in exact 1:1
     registration via a single GPU `matrix(a, b, c, d, e, f)` reflection at
     ~`0.11` opacity in light/sepia/eye-care and ~`0.068` in dark with gentle
     optical blur — zero `html2canvas`), `#curl-flap-lighting` (cylindrical
     specular crest & crease valley shading), and `#curl-flap-shadow-wrap` /
     `#curl-flap-shadow` (lifted-edge drop shadow on forward peels).
  - **True bidirectional book physics**: forward turns (`direction="forward"`,
    right→left) peel current page `N` from the right edge (`x = W → 0`) with
    the curled back-face left of the fold revealing stationary page `N + 1`;
    backward turns (`direction="backward"`, left→right) keep current page `N`
    stationary underneath while pulling previous page `N - 1` back from the
    left spine (`x = 0 → W`) with the curled back-face right of the fold
    casting a soft shadow onto page `N` (so pulling `1%` right keeps ~`98%` of
    current page `N` untouched and eliminates frame-0 screen snaps).
  Touch drags track horizontal peel progress and cached full-sheet vertical
  grab position (`yRatio ∈ [0.15, 0.85]`, zero `getBoundingClientRect` in
  `touchmove`) so bottom/top corner pulls tilt the fold line naturally
  (`~8°–16°`) while middle pulls keep a clean vertical roll; tap/keyboard
  turns animate along a `340ms` lower-corner arc (`DEFAULT_CURL_Y_RATIO = 0.72`,
  threshold 30% or flick > 0.32 px/ms) in both directions, degrade cleanly
  under `prefers-reduced-motion: reduce`, and reset all curl layers and
  `#curlBleedIframe` on settle, `snapToAlignedPage()`, `turn-style` switch,
  and `destroy()`. Tested in `tests/feat-realistic-page-curl.test.ts` and
  `tests/feat-fullscreen-sheet-curl.test.ts`.
- **P3 `light`**: 1:1 GPU `translate3d` without shadow or dim, 22% threshold or
  flick > 0.25 px/ms, 180ms fast settle.

In every mode, `scrollLeft` is written once in `land()`, `#afterScroll`
(`relocate` + progress persistence) is deferred to the next animation frame so
the landing frame drops no frames, `touchcancel` and `anim.oncancel` settle
cleanly back to an aligned page, plain taps without drag never call `snap(0, 0)`,
and `isViewportZoomed` replaces the asymmetric `scale > 1` / `scale === 1` checks.
In both paginated and scrolled modes, `touchstart` and `touchmove` now bind
`{ passive: true }` unconditionally (zero `preventDefault()` calls inside
`#onTouchMove`), and allowed touch-pan axes are declared via CSS `touch-action`
(`resolvePaginatorTouchAction`): horizontal paginated mode declares
`touch-action: pan-y` (JS owns horizontal page turns), vertical paginated mode
declares `touch-action: pan-x` (JS owns vertical page turns), and scrolled flow
keeps `touch-action: pan-x pan-y` on coarse pointers (disabling pinch-zoom while
preserving native chapter scroll and wide-table horizontal scroll) and `auto` on
fine pointers. Chapter iframe `documentElement.style.touchAction` is synced on
section `load`, `flow` changes, and `#beforeRender` (`#syncTouchAction`). In
scrolled mode, the edge-fade mask lives on the non-scrolling `#container-wrap`,
and `#pullAtEdge` reads `scrollTop`/`clientHeight`/`scrollHeight` without
forcing `getBoundingClientRect()` reflows. On coarse-pointer devices
(`isCoarseTouchPointer` / `shouldBlockReflowPinch`), reflowable books disable
whole-page touch pinch-zoom (font size is controlled via reader settings):
`:host`/`#top`/`#container` and loaded chapter documents carry non-pinch
`touch-action` declarations, `gesturestart`/`gesturechange` stay
`{ passive: false }` on the host and chapter iframe, and multi-touch
`touchmove` marks the gesture pinched and cancels any in-flight drag while
leaving desktop trackpad gestures untouched. Tested in
`tests/paginator-touch-align.test.ts`, `tests/reader-pinch-zoom.test.ts`, and
`tests/paginator-passive-touch-and-css-freeze.test.ts`.

## Integer-pixel stride lock, hard page-snap guard, and 120Hz follow-finger drag

Sub-pixel `#container` widths, fractional percentage gaps (`gap = 7%` or `4%`),
and truncated `column-width` values previously drifted across multi-column pages
so adjacent pages peeked into the viewport; interrupted drags or browser
auto-scrolls when opening Settings / modals / blur could also strand `scrollLeft`
between pages (Issue #475).

- **Exact integer stride lock (`computeIntegerPaginatedLayout`)**: In paginated
  flow, `#beforeRender` measures `#container-wrap` (which `#observer` watches to
  avoid resize loops) and quantizes `halfGap` (integer), `gap = 2 * halfGap`
  (even integer), `columnWidth` (integer), and `stride = divisor * (columnWidth + gap)`
  (exact integer `<= rawSize`). `#container` and `#cover-layer` are locked to
  that exact integer box (`overflow: hidden`, `margin-inline: auto`), `get size()`
  returns `#lockedStride`, and `View#columnize` writes both `width` and `height`
  before `expand()` so resize/rotation measurements never read a stale width.
- **Phone landscape single-column guard (`isPhoneLandscapeViewport`)**: Coarse
  touch phones in landscape (`pointer: coarse` and `Math.min(w, h) < 600`)
  clamp automatic column count to `1` so rotating a phone never splits into a
  cramped two-column desktop spread.
- **Authoritative hard page-snap guard (`resolveAlignedPageOffset`,
  `snapToAlignedPage`)**: Idle paginated scroll events check alignment and
  self-heal immediately via `#healMisalignedScroll()`; `blur`,
  `visibilitychange`, `pointercancel`, `touchcancel`, `ResizeObserver`, and
  host dialog/settings-open hooks (`usePageTurnInput` / `useFoliateView`) call
  `snapToAlignedPage()` to cancel any in-flight drag or animation and snap to
  an exact integer content-page multiple of `stride`.
- **120Hz directional-locked drag (`classifyTouchDragAxis`, `updateTouchVelocity`)**:
  Paginated touch drags wait past `TOUCH_DRAG_SLOP_PX` (`8px`) and require
  `TOUCH_AXIS_LOCK_RATIO` (`1.15×`) dominance before engaging GPU `translate3d`
  tracking (yielding to vertical gestures, taps, and active text selections
  while declarative `touch-action` lets `touchmove` stay `{ passive: true }`),
  coalesce compositor writes per animation frame (`requestAnimationFrame`), and
  smooth flick velocity with a bounded EMA immune to `dt <= 0` or pauses >
  120ms. Tested in `tests/feat-integer-paginator-snap.test.ts`.

## Native CSS `scroll-snap` adaptive-refresh pagination (iPhone default ON)

On iPhone (`platform.isIOS && isPhoneFormFactor()`), `Paginator` enables the
`scroll-snap` attribute by default (`src/pages/reader/useFoliateView.ts`),
letting WebKit/UIKit's UI-process scroll view drive horizontal drag tracking and
momentum natively at the display's hardware refresh rate (120Hz on ProMotion
iPhones with `CADisableMinimumFrameDurationOnPhone = true`, 60Hz on 60Hz
devices). iPad, Android, and desktop remain on `"default"` (the JS compositor
paginator) unless explicitly opted in. There is no user-facing Settings row for
the engine itself; on iPhone, the reader and Settings page-turn animation
pickers show only `slide` (default, native `scroll-snap`) and `curl` (page
curl), mapping any stored `cover` or `light` value to `slide` on read without
altering the four-option picker or defaults on desktop, iPad, or Android.

- **Hidden internal fallback switch**: to fall back to the legacy compositor
  paginator on iPhone (or to test alternatives), set
  `localStorage["lantern-exp-reader-page-turn-engine"] = "default"` (or call
  `window.__lanternReaderPageTurnEngine("default")` /
  `window.__lanternReaderScrollSnap(false)`). Passing `null` to
  `window.__lanternReaderPageTurnEngine(null)` clears stored overrides and
  restores the platform default. The legacy Day 5 key
  `localStorage["lantern-exp-reader-scroll-snap"]` (`"1"` / `"0"`) remains
  recognized when the unified key is absent.

When active, `shouldUseNativeScrollSnap` activates native horizontal scrolling
(`overflow-x: auto`, `scroll-snap-type: x mandatory`,
`-webkit-overflow-scrolling: touch`, `touch-action: pan-x`, hidden scrollbars)
plus a pointer-events-none `#snap-track` with per-page `.lantern-snap-slot`
elements (`scroll-snap-align: start; scroll-snap-stop: always`) directly inside
`#container` for horizontal LTR paginated sections (`cover`/`slide`/`light`):

- **Zero per-frame JS drag work**: `#onTouchMove` returns immediately while
  keeping multi-touch pinch cancellation intact; UIKit/WebKit drives horizontal
  dragging and momentum directly in the UI process at the screen's native
  refresh rate.
- **Settle, progress & cross-chapter**: `scrollend` (with a fallback debounce
  timer for older WebKit) runs `resolveScrollSnapSettlement` to emit deferred
  `relocate` updates (`<= 2` Ranges per page turn, matching the Reader marks
  budget) and load the adjacent section when landing on the leading/trailing
  buffer slot; at book start/end the buffer slot omits `scroll-snap-align` and
  clamps back to page 1 / last content page.
- **One swipe, one chapter**: the system scroller can glide on after the next
  chapter is placed and put the old chapter's offset into it, which read as a
  second chapter turn (or a page deep inside a longer chapter). `#goTo` turns
  native scrolling off while it swaps a section (`data-scroll-snap-holding`),
  and for one second after that a scroll without a new touch is undone
  (`#undoStrayScroll`). A touch ends the guard at once.
- **Programmatic turns & selection safety**: `next()`/`prev()` use native
  `scrollTo({ left, behavior: 'smooth' })`; active non-collapsed `Range`
  selections temporarily set `data-scroll-snap-selecting` (`overflow-x: hidden`)
  so dragging selection handles cannot pan the page accidentally.
- **Automatic fallback**: `flow="scrolled"`, `turn-style="curl"`, vertical
  writing mode, RTL direction, `!animated` / `prefers-reduced-motion: reduce`,
  and fixed-layout books (`fixed-layout.js`) automatically fall back to the
  existing implementation. Tested in `tests/paginator-scroll-snap.test.ts` and
  `tests/iphone-default-page-turn-engine.test.ts`.

## Full-image and zero-size sections

An EPUB section whose `#contentRange` measures zero width (such as a full-page
chapter illustration authored via `body { background-image }`, out-of-flow
positioning, or an image/SVG still sizing) previously made `View#expand()`
compute `pageCount = 0`, collapsing the iframe to `0px` (so left/right tap-zone
clicks never entered the chapter document) and leaving `pages = 2`, which
divided by `pages - 2 = 0` in `#afterScroll` and emitted `NaN` progress.
`computeExpandedPageCount` now floors every loaded section at 1 page,
`computePaginatedRelocateMetrics` and scrolled `#afterScroll` always emit finite
unit fractions, and `SectionProgress` (`progress.js`) clamps non-finite section
inputs and falls back to uniform section weights when `sizeTotal === 0`. Tested
in `tests/reader-image-and-progress.test.ts`.

## Paginated image sizing and pure single-image plates

In paginated flow, `#container` already sits inside `#top`'s outer `--_margin`
header and footer tracks. Upstream's `View#setImageSize()` subtracted
`margin * 2` a second time (`height - margin * 2`), which wasted `96px` on
every horizontal spread and crushed tall illustrations down to `~84px` on short
landscape phone viewports (`852×393`). `computePaginatedImageMaxExtent` now
sizes images against the container's actual extent with only a small
baseline/rounding cushion (plus a bounded caption allowance when a single-image
plate carries a short heading or `<figcaption>`).

Sections that hold a single illustration with no prose (`inspectSingleImageDocument`:
one top-level `img`/`svg`/`video`, no complex block structures, and at most a
short caption) are stamped with `data-lantern-single-image` in horizontal
paginated flow and laid out at the full spread width (`computeColumnizeWidth`)
instead of being cramped top-left into one half of a two-column spread; the
cover-turn mirror copies the same attribute and column width so transitions stay
1:1. Tested in `tests/sim-foliate-footnote-reflow-table.test.ts`.

## Non-superscript footnote markers and loose-anchor extraction

Upstream `footnotes.js` only treats non-EPUB-3 links as footnote references
when the link (or its direct child/parent) is a `<sup>` or styled with
superscript `vertical-align`. Chinese and older Calibre-converted EPUBs
frequently render inline endnote links as plain text markers such as `[1]`,
`〔12〕`, `(1)`, `①`–`⑳`, `*`/`†`/`‡`/`※`, or `注1` without `<sup>` or
`epub:type="noteref"`, so clicking them used to jump straight to the end of the
book. `isFootnoteReference` now also accepts those inline marker links when the
`href` carries an internal fragment (matching footnote keywords like
`fn`/`note`/`endnote`/`footnote`/`annot`/`ref`/`calibre_link`/`filepos` or a
short numbered anchor, while rejecting chapter/section fragments and any link
inside `<nav>` or TOC containers).

`extractFootnote` also now handles loose-body and shared-container footnote
anchors (`<a id="fn1">[1]</a>` directly under `doc.body` or inside a multi-note
`<div>` followed by text/inline nodes up to `<br>`, `<hr>`, a block boundary,
or the next footnote anchor) by returning a `Range` over that note slice (or
the following block when the anchor itself is empty), instead of throwing
`Failed to extract footnote` or dumping an entire shared notes container.
`isFootnoteReference` and `extractFootnote` are exported for unit tests in
`tests/feat-phrase-card-and-footnotes.test.ts`.

## Spread reflow transition snapshot (`captureReflowSnapshot`)

When the desktop side panel opens or closes and triggers a paginated spread
change (2-page ↔ 1-page), the host crossfades an inert 1:1 mirror of the
outgoing spread while the live paginator reflows once underneath
(`src/pages/reader/spread-reflow-transition.ts`). `Paginator#captureReflowSnapshot`
reads `#view.document`, `#lastLayout`, `#liveExpandedSize()`, `#container`'s
scroll offset and rect, `#vertical`/`#rtl`, single-image state, active
background, and `collectLiveDocumentCss(liveDoc)` (synchronous serialization of
inline, CSSOM, and `adoptedStyleSheets` rules plus inaccessible stylesheet link
fallbacks) in a single synchronous call. It creates zero live `Range`s and
mutates nothing in the chapter document; it lives on `Paginator` because the
layout state, private `#view`/`#container`/`#lastLayout` fields, and
`computeColumnizeWidth` / `serializeStyleSheetRules` helpers are internal to
`paginator.js`. Tested in `tests/spread-reflow-transition.test.ts`.

## Search excerpts across inline elements

`search.js` uses the matched range’s node indices to join the first and last
fragments with all intervening text. Separate nodes can have identical text.
Covered by `tests/epub-search-excerpt.test.ts`.

## Finishing a turn early

`paginator.js`'s `finishTurn()` lands the page turn in flight on its target
page at once (slide, cover or curl), and the rest of that turn — a chapter
still loading, say — runs without animating. The reader calls it when another
page-turn press arrives mid-animation (`src/components/page-turn-dispatcher.ts`
via `finishActivePageTurn` in `page-turn-transition.ts`), so quick presses
each turn a page. The request is cleared when the turn starts and ends; drag
snap-backs and pinch settles never see it.

## Restoring a finished search

`view.restoreSearch(cfis)` clears the current search marks, then marks the
given hits again without walking the book. Lantern's search panel keeps a
finished search while it is closed (closing clears the marks); reopening it on
the same query calls this instead of `search()`. Each CFI is filed under its
section through `resolveCFI`, so `#createOverlayer` draws the marks of sections
that load later, exactly as for a live search. A CFI that does not resolve is
skipped.

## Turning across a chapter boundary

Upstream turns past a section's last page by sliding into the blank edge page
and only then loading the next section, so the reader sees an empty page for
the turn and the load. In `paginator.js`:

- After each section is shown, `createSectionPrefetch` loads the next one.
  `#goTo` takes that load (`take`) instead of loading again, so the EPUB
  loader still counts one reference per section; an unused prefetch is
  unloaded once its load finishes, and nothing is prefetched after `destroy`.
- A key or tap turn (`#turnPage`) that would land on the edge page returns
  straight away. `#holdOutgoingView` pins the outgoing view where it is (it
  becomes absolutely positioned in `#container-wrap`; the iframe is not moved,
  which would reload it), clipped to the page in view and given an opaque
  background. The next section loads and lays out underneath, then
  `#releaseHeldView` turns the pinned page away in the turn style (cover and
  curl lift it off, slide and light move both pages; `none`, reduced motion
  and `finishTurn` swap at once).
- While a new section's document loads (`#sectionLoading`), `#afterScroll`
  sends no relocate: `#index` still names the old section then.

Finger drags (`snap`), vertical and RTL books, scroll-snap and scrolled mode
keep upstream's behaviour.

## The page behind a sheet

While a sheet is up on a phone, the reader is scaled down a little
(`.motion-recede`). The keyboard or a rotation can force a new layout then, and
`getBoundingClientRect` counts the scale, so `paginator.js` takes the sizes it
lays out with from `#boxOf`, which takes the scale out again. Only `pageRect`
and the point of a touch stay as they are on screen: they are compared with
other places on the screen.

## Marks a tap goes through

`view.js` asks `markAnswersTap(value)`, when the app has set it, before a tap
counts as a hit on a mark. Lantern answers no for a mark that opens nothing (a
note, a word on the watchlist, the sentence being read aloud, the flash after a jump), so the tap reaches
the highlight or the word under it. Tested in `tests/mark-tap-through.test.ts`.
