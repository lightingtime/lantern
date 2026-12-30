const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

export const isTargetFrameDocument = (doc, src) =>
    Boolean(doc) && doc.URL === src

// LANTERN: `visualViewport.scale` is a float that can drift slightly around 1
// (e.g. 0.99999 on WebKit). Both drag gating and snap settling must agree on
// the same epsilon instead of testing `> 1` on move and `=== 1` on end — that
// asymmetry let a sub-1.0 float drag scrollLeft off-center and then skip snap()
// permanently until process restart.
export const VIEWPORT_SCALE_EPSILON = 0.01
export const isViewportZoomed = scale =>
    typeof scale === 'number' && Number.isFinite(scale) && scale > 1 + VIEWPORT_SCALE_EPSILON

// LANTERN: where a box would be without the scale of the page that has stepped
// back behind a sheet. `getBoundingClientRect` counts that scale, and what it
// gives would be written back as unscaled CSS pixels. Hundredths of a pixel:
// a division must not turn 386 into 385.999, which is rounded down later.
export const unscaledBox = ({ left, top, width, height }, scale = 1) => {
    // No tolerance around 1: the page comes back slowly at the end, and a layout
    // at 0.9999 would be a pixel narrower and stay so.
    const by = scale > 0 && Number.isFinite(scale) ? scale : 1
    const own = value => Math.round(value / by * 100) / 100
    return { left: own(left), top: own(top), width: own(width), height: own(height) }
}

export const hasContainerWrapResized = (prev, next, epsilon = VIEWPORT_SCALE_EPSILON) => {
    if (!prev) return true
    if (!next || !Number.isFinite(next.width) || !Number.isFinite(next.height)) return false
    return Math.abs(next.width - prev.width) >= epsilon
        || Math.abs(next.height - prev.height) >= epsilon
}

// LANTERN: Reflowable books disable whole-page touch pinch-zoom (font size is
// adjusted in reader settings). Coarse-pointer devices block browser pinch
// gestures while desktop trackpad pinch gestures stay untouched.
export const isCoarseTouchPointer = (matchMediaFn = globalThis.matchMedia) =>
    typeof matchMediaFn === 'function' && Boolean(matchMediaFn('(pointer: coarse)')?.matches)

export const shouldBlockReflowPinch = ({ coarsePointer, touchCount = 0, isGestureEvent = false } = {}) =>
    Boolean(coarsePointer) && (Boolean(isGestureEvent) || touchCount > 1)

// LANTERN: Declare allowed touch-pan axis via CSS `touch-action` so `touchmove`
// binds `{ passive: true }` in both scrolled and paginated flows without
// calling `preventDefault()` on the compositor hot path:
// - horizontal paginated: `pan-y` (JS owns horizontal drag; browser yields X),
//   or `pan-x` when experimental native CSS `scroll-snap` owns horizontal drag
// - vertical paginated: `pan-x` (JS owns vertical drag; browser yields Y)
// - scrolled: `pan-x pan-y` on coarse pointers (native scroll + wide tables,
//   pinch-zoom blocked), or empty (`auto`) on fine pointers.
export const resolvePaginatorTouchAction = ({ scrolled = false, vertical = false, coarsePointer = false, scrollSnap = false } = {}) => {
    if (!scrolled) {
        if (vertical) return 'pan-x'
        return scrollSnap ? 'pan-x' : 'pan-y'
    }
    return coarsePointer ? 'pan-x pan-y' : ''
}

// LANTERN: Experimental M1 Day 5 native CSS `scroll-snap` 120Hz horizontal
// pagination prototype (default OFF, gated on mobile via `scroll-snap` attr).
// Automatically falls back to the existing compositor paginator for unsupported
// combinations: scrolled flow, vertical writing, RTL, `turn-style="curl"`,
// `!animated`, or `prefers-reduced-motion: reduce`.
export const shouldUseNativeScrollSnap = ({
    enabled = false,
    scrolled = false,
    vertical = false,
    rtl = false,
    animated = true,
    turnStyle = 'cover',
    reducedMotion = false,
} = {}) => {
    if (!enabled) return false
    if (scrolled || vertical || rtl) return false
    if (!animated || reducedMotion) return false
    if (turnStyle === 'curl') return false
    return true
}

// LANTERN: how long after a chapter swap a scroll without a touch is taken for
// the old chapter's glide; longer than any glide of one page.
const SNAP_LANDING_GUARD_MS = 1000

export const resolveScrollSnapSettlement = ({
    scrollLeft = 0,
    stride = 0,
    pages = 0,
    hasPrev = false,
    hasNext = false,
} = {}) => {
    const safeStride = Number.isFinite(stride) && stride > 0 ? Math.trunc(stride) : 0
    const safePages = Number.isFinite(pages) && pages > 0 ? Math.trunc(pages) : 0
    if (!(safeStride > 0) || safePages <= 2) {
        return { action: 'stay', page: 1, offset: safeStride, aligned: true }
    }
    const rawScroll = Number.isFinite(scrollLeft) ? scrollLeft : 0
    const rawPage = Math.round(rawScroll / safeStride)
    const lastContentPage = safePages - 2
    if (rawPage <= 0) {
        if (hasPrev) return { action: 'prev-section', page: 0, offset: 0, aligned: true }
        const offset = safeStride
        return { action: 'clamp', page: 1, offset, aligned: Math.abs(rawScroll - offset) <= 0.5 }
    }
    if (rawPage >= safePages - 1) {
        if (hasNext) return { action: 'next-section', page: safePages - 1, offset: (safePages - 1) * safeStride, aligned: true }
        const offset = lastContentPage * safeStride
        return { action: 'clamp', page: lastContentPage, offset, aligned: Math.abs(rawScroll - offset) <= 0.5 }
    }
    const page = Math.max(1, Math.min(lastContentPage, rawPage))
    const offset = page * safeStride
    return { action: 'page', page, offset, aligned: Math.abs(rawScroll - offset) <= 0.5 }
}

// LANTERN: a loaded section always occupies at least one page, even when its
// `#contentRange` reports zero size (e.g. a full-page illustration drawn via
// `body { background-image }`, out-of-flow positioning, or an image/SVG still
// sizing). Letting `pageCount` fall to 0 collapsed the iframe to `0px` (eating
// left/right tap-zone clicks) and left `pages = 2`, causing `(page - 1) / (pages - 2)`
// to emit `NaN` progress on relocate.
export const computeExpandedPageCount = (contentSize, size) => {
    if (!(size > 0) || !Number.isFinite(size)) return 1
    if (!Number.isFinite(contentSize) || contentSize <= 0) return 1
    return Math.max(1, Math.ceil(contentSize / size))
}

// LANTERN: keep paginated relocate metrics finite even if `pages <= 2` or
// layout metrics are transiently unmeasured.
export const computePaginatedRelocateMetrics = ({ page, pages }) => {
    const safePages = Number.isFinite(pages) ? pages : 0
    const textPages = safePages - 2
    if (!(textPages > 0)) return { fraction: 0, size: 1 }
    const safePage = Number.isFinite(page) ? page : 1
    return {
        fraction: Math.max(0, Math.min(1, (safePage - 1) / textPages)),
        size: 1 / textPages,
    }
}

const SINGLE_IMAGE_ATTR = 'data-lantern-single-image'
const SINGLE_IMAGE_MAX_CAPTION_CHARS = 140
const SINGLE_IMAGE_MIN_INTRINSIC_PX = 120

// LANTERN: `#container` already sits inside `#top`'s outer `--_margin`
// header/footer tracks, so subtracting `margin * 2` again in `setImageSize`
// double-counted the vertical margin and crushed tall images down to ~84px
// in mobile landscape (`852x393`). Reserve only a small baseline/rounding
// cushion (plus a bounded caption allowance when a single-image plate also
// carries a short heading or figcaption) so illustrations use the reading
// area without spilling onto an extra blank page.
export const computePaginatedImageMaxExtent = (availableExtent, captionAllowance = 0) => {
    if (!(availableExtent > 0) || !Number.isFinite(availableExtent)) return 1
    const cushion = Math.min(8, Math.floor(availableExtent * 0.04))
    const safeCaption = Number.isFinite(captionAllowance) && captionAllowance > 0
        ? Math.min(captionAllowance, Math.floor(availableExtent * 0.3))
        : 0
    return Math.max(1, Math.floor(availableExtent - cushion - safeCaption))
}

// LANTERN: detects sections that are pure single-illustration plates (cover
// pages, full-page PNG/SVG art, or a single `<figure>` with a short caption)
// so wide two-column spreads present them centered across the full spread
// instead of squeezing them top-left inside a single half-column.
export const inspectSingleImageDocument = doc => {
    const body = doc?.body
    if (!body || typeof body.querySelectorAll !== 'function') {
        return { isSingleImage: false, hasCaption: false }
    }
    if (body.querySelector('table, ul, ol, pre, blockquote, form')) {
        return { isSingleImage: false, hasCaption: false }
    }
    const rawMedia = Array.from(body.querySelectorAll('img, svg, video'))
    const topMedia = rawMedia.filter(el => {
        const parent = el.parentElement
        return !parent || typeof parent.closest !== 'function' || !parent.closest('svg')
    })
    if (topMedia.length !== 1) {
        return { isSingleImage: false, hasCaption: false }
    }
    const media = topMedia[0]
    const tag = String(media.localName || media.tagName || '').toLowerCase()
    if (tag === 'img') {
        const nw = Number(media.naturalWidth)
        const nh = Number(media.naturalHeight)
        if (nw > 0 && nh > 0 && Math.max(nw, nh) < SINGLE_IMAGE_MIN_INTRINSIC_PX) {
            return { isSingleImage: false, hasCaption: false }
        }
    }
    const totalLen = (body.textContent ?? '').trim().length
    const svgLen = tag === 'svg' ? (media.textContent ?? '').trim().length : 0
    const captionLen = Math.max(0, totalLen - svgLen)
    if (captionLen > SINGLE_IMAGE_MAX_CAPTION_CHARS) {
        return { isSingleImage: false, hasCaption: false }
    }
    const textBlocks = Array.from(body.querySelectorAll('p, h1, h2, h3, h4, h5, h6, figcaption'))
        .filter(el => (el.textContent ?? '').trim().length > 0)
    if (textBlocks.length > 2) {
        return { isSingleImage: false, hasCaption: false }
    }
    return { isSingleImage: true, hasCaption: captionLen > 0 }
}

export const isPureSingleImageDocument = doc =>
    inspectSingleImageDocument(doc).isSingleImage

export const computeColumnizeWidth = ({ width, gap, columnWidth, singleImage, vertical }) => {
    if (!vertical && singleImage && Number.isFinite(width) && width > 0) {
        const safeGap = Number.isFinite(gap) && gap > 0 ? gap : 0
        return Math.max(1, Math.trunc(width - safeGap))
    }
    return Math.trunc(columnWidth)
}

// LANTERN: Phone landscape single-column guard & exact integer-pixel stride lock.
// Fractional column-width / gap / scrollLeft offsets accumulate 2-15px drift across
// pages in WebKit/Blink multi-column layout so previous/next page text bleeds into
// the viewport. Quantizing halfGap, gap (even int), columnWidth (int), and stride
// = divisor * (columnWidth + gap) locks every column boundary to exact CSS pixels.
export const PHONE_LANDSCAPE_SHORT_EDGE_MAX = 600

export const isPhoneLandscapeViewport = ({
    viewportWidth,
    viewportHeight,
    coarsePointer = false,
}) => {
    if (!coarsePointer) return false
    if (!Number.isFinite(viewportWidth) || !Number.isFinite(viewportHeight)) return false
    const w = Math.max(0, viewportWidth)
    const h = Math.max(0, viewportHeight)
    return w > h && Math.min(w, h) < PHONE_LANDSCAPE_SHORT_EDGE_MAX
}

export const computeIntegerPaginatedLayout = ({
    rawWidth,
    rawHeight,
    gapFraction = 0,
    maxInlineSize = 720,
    maxColumnCount = 1,
    vertical = false,
    coarsePointer = false,
    viewportWidth = rawWidth,
    viewportHeight = rawHeight,
}) => {
    const safeRawWidth = Number.isFinite(rawWidth) && rawWidth > 0 ? Math.floor(rawWidth) : 1
    const safeRawHeight = Number.isFinite(rawHeight) && rawHeight > 0 ? Math.floor(rawHeight) : 1
    const rawPrimary = vertical ? safeRawHeight : safeRawWidth
    const rawCross = vertical ? safeRawWidth : safeRawHeight
    const effectiveMaxCols = !vertical && isPhoneLandscapeViewport({
        viewportWidth,
        viewportHeight,
        coarsePointer,
    })
        ? 1
        : Math.max(1, Number.isFinite(maxColumnCount) ? Math.floor(maxColumnCount) : 1)
    const safeMaxInline = Number.isFinite(maxInlineSize) && maxInlineSize > 0
        ? maxInlineSize
        : rawPrimary
    const divisor = Math.min(effectiveMaxCols, Math.max(1, Math.ceil(rawPrimary / safeMaxInline)))
    const g = Number.isFinite(gapFraction) && gapFraction > 0 && gapFraction < 0.9 ? gapFraction : 0
    const rawGap = g > 0 ? (-g / (g - 1)) * rawPrimary : 0
    const slotBudget = Math.max(1, Math.floor(rawPrimary / divisor))
    const maxHalfGap = Math.max(0, Math.floor((slotBudget - 1) / 2))
    const halfGap = Math.min(maxHalfGap, Math.max(0, Math.round(rawGap / 2)))
    const gap = halfGap * 2
    const columnWidth = Math.max(1, slotBudget - gap)
    const stride = divisor * (columnWidth + gap)
    return {
        width: vertical ? rawCross : stride,
        height: vertical ? stride : rawCross,
        stride,
        gap,
        halfGap,
        columnWidth,
        divisor,
    }
}

// LANTERN: Hard page-snap invariant for Issue #475. Every idle paginated state
// must rest on an exact integer content-page multiple of `stride` (never mid-page
// and never stranded on a blank leading/trailing buffer page).
export const resolveAlignedPageOffset = ({ scrollOffset, stride, pages, rtl = false }) => {
    const safeStride = Number.isFinite(stride) && stride > 0 ? Math.trunc(stride) : 0
    if (!(safeStride > 0)) return { page: 0, offset: 0, aligned: true }
    const rawScroll = Number.isFinite(scrollOffset) ? scrollOffset : 0
    const absScroll = Math.abs(rawScroll)
    const rawPage = Math.round(absScroll / safeStride)
    const hasContentPages = Number.isFinite(pages) && pages > 2
    const minValidPage = hasContentPages ? 1 : 0
    const maxValidPage = hasContentPages ? Math.trunc(pages) - 2 : 1
    const page = Math.max(minValidPage, Math.min(maxValidPage, rawPage))
    const offset = page === 0 ? 0 : page * safeStride * (rtl ? -1 : 1)
    const aligned = Math.abs(rawScroll - offset) <= 0.5
    return { page, offset, aligned }
}

// LANTERN: 120Hz follow-finger touch axis lock. Requires movement past 8px slop
// with >= 1.15x primary-axis dominance before claiming the gesture so taps and
// vertical/selection gestures never shift the page or trigger WebView pointercancel.
export const TOUCH_DRAG_SLOP_PX = 8
export const TOUCH_AXIS_LOCK_RATIO = 1.15

export const classifyTouchDragAxis = ({
    totalPrimary,
    totalCross,
    slop = TOUCH_DRAG_SLOP_PX,
    ratio = TOUCH_AXIS_LOCK_RATIO,
}) => {
    const absPrimary = Number.isFinite(totalPrimary) ? Math.abs(totalPrimary) : 0
    const absCross = Number.isFinite(totalCross) ? Math.abs(totalCross) : 0
    if (absPrimary < slop && absCross < slop) return 'pending'
    if (absPrimary > absCross * ratio) return 'page'
    if (absCross > absPrimary * ratio) return 'cross'
    if (Math.max(absPrimary, absCross) >= slop * 1.5) {
        return absPrimary >= absCross ? 'page' : 'cross'
    }
    return 'pending'
}

export const updateTouchVelocity = ({ prevVelocity = 0, delta = 0, dt = 0 }) => {
    const prev = Number.isFinite(prevVelocity) ? prevVelocity : 0
    if (!Number.isFinite(delta) || !Number.isFinite(dt) || dt <= 0) return prev
    if (dt > 120) return 0
    const instant = delta / dt
    if (!Number.isFinite(instant)) return prev
    return prev === 0 ? instant : prev * 0.35 + instant * 0.65
}

// LANTERN: page-turn motion profiles chosen with maple (2026-12-08, curl added 2026-12-11):
//   cover (P2, default): 280ms critical-damping dual-layer cover + warm paper shadow + 5% parallax/dim, 32% threshold
//   slide (P1): 240–340ms velocity-matched smooth GPU slide (300ms single-segment for tap/key) + seam shadow, 35% threshold
//   curl (2B): 340ms Apple Books style 3-layer realistic paper curl with interactive corner tilt + theme paper back-face, 30% threshold
//   light (P3): 180ms crisp flat GPU slide without shadow or dim, 22% threshold
export const PAGE_TURN_PROFILES = {
    cover: {
        threshold: 0.32,
        flickVelocity: 0.35,
        durationMs: 280,
        minDurationMs: 160,
        maxDurationMs: 280,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        shadow: true,
        parallax: true,
    },
    slide: {
        threshold: 0.35,
        flickVelocity: 0.35,
        durationMs: 300,
        minDurationMs: 240,
        maxDurationMs: 340,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        shadow: true,
        parallax: false,
    },
    curl: {
        threshold: 0.30,
        flickVelocity: 0.32,
        durationMs: 340,
        minDurationMs: 180,
        maxDurationMs: 380,
        easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        shadow: true,
        parallax: false,
    },
    light: {
        threshold: 0.22,
        flickVelocity: 0.25,
        durationMs: 180,
        minDurationMs: 120,
        maxDurationMs: 180,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        shadow: false,
        parallax: false,
    },
}

export const getPageTurnProfile = turnStyle =>
    PAGE_TURN_PROFILES[turnStyle] ?? PAGE_TURN_PROFILES.cover

// LANTERN: computes a single continuous settle duration (ms) with zero
// two-stage pause. Programmatic tap/keyboard turns (`remainFraction >= 0.99`
// and `velocity === 0`) always take the profile's canonical single-segment
// `durationMs`; manual drag releases scale smoothly by release speed and
// remaining travel.
export const computeSettleDuration = ({ turnStyle = 'cover', remainFraction = 1, velocity = 0 }) => {
    const profile = getPageTurnProfile(turnStyle)
    const remain = Math.max(0.05, Math.min(1, Number.isFinite(remainFraction) ? remainFraction : 1))
    const speed = Number.isFinite(velocity) ? Math.abs(velocity) : 0
    if (remain >= 0.99 && speed === 0) return profile.durationMs
    if (turnStyle === 'slide') {
        // P1 drag release: faster flick lands closer to 240ms, slow drag settles softly up to 340ms
        const speedT = Math.min(1, speed / 1.4)
        const base = profile.maxDurationMs - (profile.maxDurationMs - profile.minDurationMs) * speedT
        return Math.round(Math.max(profile.minDurationMs, Math.min(profile.maxDurationMs, base * (0.72 + 0.28 * remain))))
    }
    const scaled = profile.durationMs * (0.55 + 0.45 * remain)
    const speedBoost = 1 - Math.min(0.25, speed * 0.18)
    return Math.round(Math.max(profile.minDurationMs, Math.min(profile.maxDurationMs, scaled * speedBoost)))
}

// LANTERN: isolates only the single underlying page inside `#view.element`
// during P2 cover turns so the -5% horizontal parallax never pulls the
// following page (page N+2) into the right margin of the viewport.
export const computeCoverUnderlayClip = ({ curScroll, size, viewSize, dir }) => {
    if (!(size > 0) || !(viewSize > 0)) return ''
    const pageStart = dir > 0 ? curScroll + size : curScroll
    const left = Math.max(0, pageStart)
    const right = Math.max(0, viewSize - (pageStart + size))
    return `inset(0 ${right}px 0 ${left}px)`
}

// LANTERN: 120Hz Apple Books style realistic page-curl geometry & theme paper
// palette. Pure DOM-free math so both Paginator and unit tests verify the exact
// fold-line polygons, isometric reflection, and dark-mode safe back-face tints.
export const DEFAULT_CURL_Y_RATIO = 0.72
export const CURL_Y_RATIO_MIN = 0.15
export const CURL_Y_RATIO_MAX = 0.85

export const clampCurlYRatio = yRatio => {
    if (!Number.isFinite(yRatio)) return DEFAULT_CURL_Y_RATIO
    return Math.max(CURL_Y_RATIO_MIN, Math.min(CURL_Y_RATIO_MAX, yRatio))
}

export const easeOutCurl = t => {
    const x = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 1))
    const inv = 1 - x
    return 1 - inv * inv * inv
}

const clampByte = n => Math.max(0, Math.min(255, Math.round(n)))

const rgbToHex = (r, g, b) =>
    `#${[r, g, b].map(c => clampByte(c).toString(16).padStart(2, '0')).join('')}`.toUpperCase()

const parseCssRgb = css => {
    if (typeof css !== 'string' || !css.trim()) return null
    const hex6 = css.match(/#([0-9a-f]{6})\b/i)
    if (hex6) {
        const n = parseInt(hex6[1], 16)
        return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 }
    }
    const hex3 = css.match(/#([0-9a-f]{3})\b/i)
    if (hex3) {
        const s = hex3[1]
        return {
            r: parseInt(s[0] + s[0], 16),
            g: parseInt(s[1] + s[1], 16),
            b: parseInt(s[2] + s[2], 16),
            a: 1,
        }
    }
    const fn = css.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)/i)
    if (fn) {
        const a = fn[4] !== undefined ? Number(fn[4]) : 1
        if (!(a > 0)) return null
        return {
            r: clampByte(Number(fn[1])),
            g: clampByte(Number(fn[2])),
            b: clampByte(Number(fn[3])),
            a,
        }
    }
    return null
}

export const computeCurlPaperPalette = (backgroundCss, prefersDark = false) => {
    const parsed = parseCssRgb(backgroundCss)
    const r = parsed ? parsed.r : (prefersDark ? 18 : 246)
    const g = parsed ? parsed.g : (prefersDark ? 18 : 242)
    const b = parsed ? parsed.b : (prefersDark ? 22 : 234)
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
    const isDark = luminance < 0.45
    const paperBg = rgbToHex(r, g, b)
    if (isDark) {
        return {
            isDark: true,
            paperBg,
            base: rgbToHex(r + 9, g + 10, b + 11),
            highlight: rgbToHex(r + 24, g + 26, b + 30),
            shade: rgbToHex(r * 0.72, g * 0.72, b * 0.74),
            edge: rgbToHex(r + 16, g + 17, b + 19),
            shadowRgb: '0, 0, 0',
            underShadowAlpha: 0.52,
            flapShadowAlpha: 0.34,
            bleedOpacity: 0.068,
            innerCreaseAlpha: 0.24,
            flapSpecAlpha: 0.02,
            flapFoldShadeAlpha: 0.32,
        }
    }
    if (r >= 250 && g >= 250 && b >= 250) {
        return {
            isDark: false,
            paperBg,
            base: '#F6F2EA',
            highlight: '#FFFDF9',
            shade: '#E1DBD0',
            edge: '#ECE7DD',
            shadowRgb: '42, 30, 14',
            underShadowAlpha: 0.24,
            flapShadowAlpha: 0.16,
            bleedOpacity: 0.11,
            innerCreaseAlpha: 0.095,
            flapSpecAlpha: 0.28,
            flapFoldShadeAlpha: 0.15,
        }
    }
    return {
        isDark: false,
        paperBg,
        base: rgbToHex(r * 0.95, g * 0.945, b * 0.93),
        highlight: rgbToHex(r + (255 - r) * 0.42, g + (255 - g) * 0.42, b + (255 - b) * 0.42),
        shade: rgbToHex(r * 0.87, g * 0.86, b * 0.84),
        edge: rgbToHex(r * 0.93, g * 0.925, b * 0.91),
        shadowRgb: '42, 30, 14',
        underShadowAlpha: 0.24,
        flapShadowAlpha: 0.16,
        bleedOpacity: 0.115,
        innerCreaseAlpha: 0.10,
        flapSpecAlpha: 0.24,
        flapFoldShadeAlpha: 0.16,
    }
}

export const computeCurlReflectionMatrix = (foldCenterX, centerY, tiltRad) => {
    const cx = Number.isFinite(foldCenterX) ? foldCenterX : 0
    const cy = Number.isFinite(centerY) ? centerY : 0
    const rad = Number.isFinite(tiltRad) ? tiltRad : 0
    const nx = Math.cos(rad)
    const ny = Math.sin(rad)
    const dot = cx * nx + cy * ny
    const a = 1 - 2 * nx * nx
    const b = -2 * nx * ny
    const c = b
    const d = 1 - 2 * ny * ny
    const e = 2 * nx * dot
    const f = 2 * ny * dot
    return {
        a,
        b,
        c,
        d,
        e,
        f,
        css: `matrix(${a.toFixed(6)}, ${b.toFixed(6)}, ${c.toFixed(6)}, ${d.toFixed(6)}, ${e.toFixed(2)}, ${f.toFixed(2)})`,
    }
}

export const computeCurlContentClipPath = ({
    xTop,
    xBot,
    sheetHeight,
    contentLeft = 0,
    contentTop = 0,
    contentWidth,
    contentHeight,
    progress = 0,
    direction = 'forward',
}) => {
    const isBackward = direction === 'backward'
    const u = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
    if (!isBackward && u <= 0.001) return ''
    if (isBackward && u >= 0.999) return ''
    if (!isBackward && u >= 0.999) return 'polygon(0px 0px, 0px 0px, 0px 0px)'
    if (isBackward && u <= 0.001) return 'polygon(0px 0px, 0px 0px, 0px 0px)'
    const H = Number.isFinite(sheetHeight) && sheetHeight > 0 ? sheetHeight : 1
    const cW = Number.isFinite(contentWidth) && contentWidth > 0 ? contentWidth : 1
    const cH = Number.isFinite(contentHeight) && contentHeight > 0 ? contentHeight : 1
    const xFoldAtSheetY = y => xTop + (xBot - xTop) * (y / H)
    const rect = [[0, 0], [cW, 0], [cW, cH], [0, cH]]
    const clipped = clipConvexHalfPlane(rect, (lx, ly) => (xFoldAtSheetY(ly + contentTop) - contentLeft) - lx)
    return clipped.length >= 3
        ? formatClipPolygon(clipped)
        : 'polygon(0px 0px, 0px 0px, 0px 0px)'
}

const clipConvexHalfPlane = (poly, evalFn) => {
    const out = []
    const len = poly.length
    for (let i = 0; i < len; i++) {
        const a = poly[i]
        const b = poly[(i + 1) % len]
        const da = evalFn(a[0], a[1])
        const db = evalFn(b[0], b[1])
        const aIn = da >= -1e-6
        const bIn = db >= -1e-6
        if (aIn) out.push(a)
        if (aIn !== bIn) {
            const denom = da - db
            if (Math.abs(denom) > 1e-9) {
                const t = da / denom
                out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
            }
        }
    }
    const dedup = []
    for (let i = 0; i < out.length; i++) {
        const p = out[i]
        const prev = dedup.length > 0 ? dedup[dedup.length - 1] : null
        if (!prev || Math.abs(p[0] - prev[0]) > 0.05 || Math.abs(p[1] - prev[1]) > 0.05) {
            dedup.push(p)
        }
    }
    if (dedup.length > 1) {
        const first = dedup[0]
        const last = dedup[dedup.length - 1]
        if (Math.abs(first[0] - last[0]) <= 0.05 && Math.abs(first[1] - last[1]) <= 0.05) {
            dedup.pop()
        }
    }
    return dedup
}

const formatClipPolygon = pts =>
    `polygon(${pts.map(([x, y]) => `${x.toFixed(2)}px ${y.toFixed(2)}px`).join(', ')})`

export const computeCurlGeometry = ({
    width,
    height,
    progress = 0,
    yRatio = DEFAULT_CURL_Y_RATIO,
    direction = 'forward',
}) => {
    const isBackward = direction === 'backward'
    const resolvedDirection = isBackward ? 'backward' : 'forward'
    const W = Number.isFinite(width) && width > 0 ? width : 1
    const H = Number.isFinite(height) && height > 0 ? height : 1
    const u = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0))
    const safeY = clampCurlYRatio(yRatio)
    const foldCenterX = isBackward ? W * u : W * (1 - u)
    const active = u > 0.001 && u < 0.999
    const verticalBias = (safeY - 0.5) * 2
    const sinArc = active ? Math.sin(Math.PI * u) : 0
    const tiltEnvelope = sinArc > 0 ? Math.pow(sinArc, 0.75) : 0
    const rawTiltDeg = (isBackward ? -1 : 1) * verticalBias * 20 * tiltEnvelope
    const rawDxHalf = (H / 2) * Math.tan((rawTiltDeg * Math.PI) / 180)
    const maxDxHalf = W * 0.42
    const dxHalf = Math.max(-maxDxHalf, Math.min(maxDxHalf, rawDxHalf))
    const tiltRad = Math.atan2(dxHalf * 2, H) || 0
    const tiltDeg = ((tiltRad * 180) / Math.PI) || 0
    const xTop = foldCenterX + dxHalf
    const xBot = foldCenterX - dxHalf
    const xFoldAt = y => xTop + (xBot - xTop) * (y / H)
    const rect = [[0, 0], [W, 0], [W, H], [0, H]]
    const unpeeled = clipConvexHalfPlane(rect, (x, y) => xFoldAt(y) - x)
    const peeled = clipConvexHalfPlane(rect, (x, y) => x - xFoldAt(y))
    const nx = Math.cos(tiltRad)
    const ny = Math.sin(tiltRad)
    const cy = H / 2
    const signedDist = (x, y) => (x - foldCenterX) * nx + (y - cy) * ny
    const reflect = ([x, y]) => {
        const d = signedDist(x, y)
        return [x - 2 * d * nx, y - 2 * d * ny]
    }
    const reflection = computeCurlReflectionMatrix(foldCenterX, cy, tiltRad)

    let flapPoly
    let flapWidth = 0
    let rollWidth = 0
    let flapEdgeLength = 0
    let flapEdgeStart = null
    let flapEdgeAngleDeg = tiltDeg * 2
    let underShadowOrigin = [foldCenterX, cy]

    if (!isBackward) {
        flapPoly = peeled.map(reflect)
        for (let i = 0; i < peeled.length; i++) {
            const d = signedDist(peeled[i][0], peeled[i][1])
            if (d > flapWidth) flapWidth = d
        }
        rollWidth = Math.min(flapWidth, Math.max(36, W * 0.24))

        let yA = 0
        let yB = 0
        if (xTop < W || xBot < W) {
            const denom = xBot - xTop
            const yCross = Math.abs(denom) > 1e-6 ? H * (W - xTop) / denom : 0
            yA = xTop < W ? 0 : Math.max(0, Math.min(H, yCross))
            yB = xBot < W ? H : Math.max(0, Math.min(H, yCross))
            if (yA > yB) {
                const tmp = yA
                yA = yB
                yB = tmp
            }
        }
        flapEdgeLength = Math.max(0, yB - yA)
        flapEdgeStart = flapEdgeLength > 0.5 ? reflect([W, yA]) : null
        flapEdgeAngleDeg = tiltDeg * 2
    } else {
        let maxRightDist = 0
        for (let i = 0; i < peeled.length; i++) {
            const d = signedDist(peeled[i][0], peeled[i][1])
            if (d > maxRightDist) maxRightDist = d
        }
        const targetBackFlap = Math.min(W * 0.36, W * sinArc * 0.44)
        flapWidth = active ? Math.max(0, Math.min(maxRightDist, targetBackFlap)) : 0
        flapPoly = active && flapWidth > 0.5
            ? clipConvexHalfPlane(peeled, (x, y) => flapWidth - signedDist(x, y))
            : []
        rollWidth = Math.min(flapWidth, Math.max(36, W * 0.26))
        underShadowOrigin = [foldCenterX + flapWidth * nx, cy + flapWidth * ny]
    }

    const shadowEnvelope = Math.min(1, Math.max(0, sinArc) * 1.45)
    const underShadowWidth = Math.round(Math.max(20, Math.min(68, W * (0.07 + 0.08 * sinArc))))
    const underShadowOpacity = active ? shadowEnvelope : 0
    const flapShadowOpacity = !isBackward && active && flapEdgeLength > 0.5 ? shadowEnvelope : 0
    const innerCreaseWidth = Math.round(Math.max(12, Math.min(28, W * 0.055)))
    const innerCreaseOpacity = active ? shadowEnvelope : 0

    let topClipPath = ''
    if (!isBackward) {
        if (u > 0.001) {
            topClipPath = unpeeled.length >= 3
                ? formatClipPolygon(unpeeled)
                : 'polygon(0px 0px, 0px 0px, 0px 0px)'
        }
    } else if (u < 0.999) {
        topClipPath = u > 0.001 && unpeeled.length >= 3
            ? formatClipPolygon(unpeeled)
            : 'polygon(0px 0px, 0px 0px, 0px 0px)'
    }
    const flapClipPath = active && flapPoly.length >= 3
        ? formatClipPolygon(flapPoly)
        : ''

    return {
        direction: resolvedDirection,
        progress: u,
        yRatio: safeY,
        foldCenterX,
        tiltDeg,
        xTop,
        xBot,
        unpeeled,
        peeled,
        flapPoly,
        topClipPath,
        flapClipPath,
        flapWidth,
        rollWidth,
        underShadowWidth,
        underShadowOpacity,
        underShadowOrigin,
        flapShadowOpacity,
        flapEdgeStart,
        flapEdgeLength,
        flapEdgeAngleDeg,
        innerCreaseWidth,
        innerCreaseOpacity,
        reflectionMatrix: [reflection.a, reflection.b, reflection.c, reflection.d, reflection.e, reflection.f],
        reflectionMatrixCss: reflection.css,
        diag: Math.ceil(Math.hypot(W, H)) + 16,
    }
}

// LANTERN: 1:1 inert cover/curl mirror synchronization helpers.
// The live chapter document is mutated after initial load by Lantern's reader
// typography, font-face installers, dark-media guard, word marks, pregloss
// ruby wrappers, Chinese sentence-gloss `::before` lines, dual-track weave,
// and potentially CSSOM `insertRule()` / `adoptedStyleSheets`. Mirroring all
// active stylesheets (preserving cascade order and keeping loaded `<link>` and
// `@font-face` `<style>` nodes in place), `<html>`/`<body>` attributes, and
// live body DOM keeps `#cover-layer` 0.00px pixel-identical to the live iframe.
const hashMirrorString = str => {
    let h = 2166136261
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i)
        h = Math.imul(h, 16777619)
    }
    return (h >>> 0).toString(36)
}

export const serializeStyleSheetRules = sheet => {
    if (!sheet) return null
    try {
        const rules = sheet.cssRules
        if (!rules) return null
        const parts = []
        for (let i = 0; i < rules.length; i++) {
            const text = rules[i]?.cssText
            if (text) parts.push(text)
        }
        return parts.join('\n')
    } catch {
        return null
    }
}

export const serializeStyleElementCss = styleEl => {
    if (!styleEl) return ''
    const rawText = typeof styleEl.textContent === 'string' ? styleEl.textContent : ''
    let sheet = null
    try {
        sheet = styleEl.sheet ?? null
    } catch {
        sheet = null
    }
    const cssomText = serializeStyleSheetRules(sheet)
    if (cssomText !== null) {
        if (cssomText.length > 0 || rawText.trim().length === 0) return cssomText
    }
    return rawText
}

// LANTERN: Synchronously collect active CSS text from a live chapter document
// so an inert `about:blank` reflow-transition snapshot paints on frame 0
// without waiting for async `<link rel="stylesheet">` fetches.
export const collectLiveDocumentCss = liveDoc => {
    if (!liveDoc) return { cssText: '', fallbackLinks: [] }
    const chunks = []
    const fallbackLinks = []
    const sheets = liveDoc.styleSheets
    if (sheets) {
        for (let i = 0; i < sheets.length; i++) {
            const sheet = sheets[i]
            if (!sheet || sheet.disabled) continue
            const css = serializeStyleSheetRules(sheet)
            if (css !== null) {
                if (css.length > 0) {
                    const media = sheet.media?.mediaText
                    chunks.push(media && media !== 'all' ? `@media ${media} {\n${css}\n}` : css)
                }
            } else {
                const owner = sheet.ownerNode
                const href = owner?.getAttribute?.('href') || sheet.href
                if (href) fallbackLinks.push({ href, media: owner?.getAttribute?.('media') || '' })
            }
        }
    }
    const adopted = liveDoc.adoptedStyleSheets
    if (adopted && adopted.length > 0) {
        for (let i = 0; i < adopted.length; i++) {
            const sheet = adopted[i]
            if (!sheet || sheet.disabled) continue
            const css = serializeStyleSheetRules(sheet)
            if (css) {
                const media = sheet.media?.mediaText
                chunks.push(media && media !== 'all' ? `@media ${media} {\n${css}\n}` : css)
            }
        }
    }
    return { cssText: chunks.join('\n'), fallbackLinks }
}

export const syncElementAttributes = (sourceEl, targetEl) => {
    if (!sourceEl || !targetEl) return
    const keep = new Set()
    const attrs = sourceEl.attributes
    if (attrs) {
        for (let i = 0; i < attrs.length; i++) {
            const attr = attrs[i]
            if (!attr) continue
            const ns = attr.namespaceURI || null
            const key = ns ? `${ns}\0${attr.localName || attr.name}` : attr.name
            keep.add(key)
            try {
                if (ns && typeof targetEl.setAttributeNS === 'function') {
                    const cur = typeof targetEl.getAttributeNS === 'function'
                        ? targetEl.getAttributeNS(ns, attr.localName || attr.name)
                        : null
                    if (cur !== attr.value) targetEl.setAttributeNS(ns, attr.name, attr.value)
                } else if (targetEl.getAttribute(attr.name) !== attr.value) {
                    targetEl.setAttribute(attr.name, attr.value)
                }
            } catch {
                // Ignore read-only XML namespace declarations on XHTML roots.
            }
        }
    }
    const targetAttrs = targetEl.attributes ? Array.from(targetEl.attributes) : []
    for (let i = 0; i < targetAttrs.length; i++) {
        const attr = targetAttrs[i]
        if (!attr) continue
        const ns = attr.namespaceURI || null
        const key = ns ? `${ns}\0${attr.localName || attr.name}` : attr.name
        if (!keep.has(key)) {
            try {
                if (ns && typeof targetEl.removeAttributeNS === 'function') {
                    targetEl.removeAttributeNS(ns, attr.localName || attr.name)
                } else {
                    targetEl.removeAttribute(attr.name)
                }
            } catch {}
        }
    }
}

const elementAttrSignature = el => {
    const attrs = el?.attributes
    if (!attrs || attrs.length === 0) return ''
    const pairs = []
    for (let i = 0; i < attrs.length; i++) {
        const a = attrs[i]
        if (!a) continue
        pairs.push(`${a.name}=${a.value}`)
    }
    pairs.sort()
    return pairs.join('\0')
}

const isStylesheetLink = el =>
    el?.nodeType === 1
    && String(el.localName || el.tagName || '').toLowerCase() === 'link'
    && /\bstylesheet\b/i.test(el.getAttribute?.('rel') || '')

const isStyleElement = el =>
    el?.nodeType === 1
    && String(el.localName || el.tagName || '').toLowerCase() === 'style'

const stylesheetLinkKey = el =>
    `${el.getAttribute?.('href') || ''}\0${el.getAttribute?.('media') || ''}`

const precedesInDocument = (a, b) =>
    typeof a?.compareDocumentPosition === 'function'
    && Boolean(a.compareDocumentPosition(b) & 4)

export const syncDocumentStyles = (liveDoc, mirrorDoc) => {
    if (!liveDoc || !mirrorDoc) return

    // 1. Reconcile <head> <link rel="stylesheet"> and <style> in exact cascade order,
    //    keeping already-loaded <link> and unchanged @font-face <style> nodes in place.
    if (liveDoc.head && mirrorDoc.head) {
        const mirrorHead = mirrorDoc.head
        const existingLinks = new Map()
        const existingStylesByExact = new Map()
        const existingStylesById = new Map()
        const allExisting = []

        const mirrorChildren = mirrorHead.children || []
        for (let i = 0; i < mirrorChildren.length; i++) {
            const el = mirrorChildren[i]
            if (isStylesheetLink(el)) {
                allExisting.push(el)
                const k = stylesheetLinkKey(el)
                const bucket = existingLinks.get(k)
                if (bucket) bucket.push(el)
                else existingLinks.set(k, [el])
            } else if (isStyleElement(el)) {
                allExisting.push(el)
                const exactKey = `${serializeStyleElementCss(el)}\0${elementAttrSignature(el)}`
                const bucket = existingStylesByExact.get(exactKey)
                if (bucket) bucket.push(el)
                else existingStylesByExact.set(exactKey, [el])
                const id = el.getAttribute?.('id')
                if (id && !existingStylesById.has(id)) existingStylesById.set(id, el)
            }
        }

        const claimed = new Set()
        const takeFrom = (map, key) => {
            const bucket = map.get(key)
            if (!bucket) return null
            while (bucket.length > 0) {
                const candidate = bucket.shift()
                if (!claimed.has(candidate)) {
                    claimed.add(candidate)
                    return candidate
                }
            }
            return null
        }

        const desired = []
        const liveChildren = liveDoc.head.children || []
        for (let i = 0; i < liveChildren.length; i++) {
            const el = liveChildren[i]
            if (isStylesheetLink(el)) {
                let target = takeFrom(existingLinks, stylesheetLinkKey(el))
                if (!target) target = mirrorDoc.createElement('link')
                syncElementAttributes(el, target)
                target.disabled = Boolean(el.disabled || el.sheet?.disabled)
                desired.push(target)
            } else if (isStyleElement(el)) {
                const css = serializeStyleElementCss(el)
                const exactKey = `${css}\0${elementAttrSignature(el)}`
                let target = takeFrom(existingStylesByExact, exactKey)
                if (!target) {
                    const id = el.getAttribute?.('id')
                    const byId = id ? existingStylesById.get(id) : null
                    if (byId && !claimed.has(byId)) {
                        claimed.add(byId)
                        target = byId
                    } else {
                        target = mirrorDoc.createElement('style')
                    }
                    syncElementAttributes(el, target)
                    if (target.textContent !== css) target.textContent = css
                }
                target.disabled = Boolean(el.disabled || el.sheet?.disabled)
                desired.push(target)
            }
        }

        const desiredSet = new Set(desired)
        for (let i = 0; i < allExisting.length; i++) {
            if (!desiredSet.has(allExisting[i])) allExisting[i].remove()
        }

        for (let i = desired.length - 1; i >= 0; i--) {
            const node = desired[i]
            const next = i + 1 < desired.length ? desired[i + 1] : null
            const alreadyInOrder = node.parentNode === mirrorHead
                && (next === null || precedesInDocument(node, next))
            if (!alreadyInOrder) mirrorHead.insertBefore(node, next)
        }
    }

    // 2. Mirror <style> nodes placed directly under documentElement (when head was
    //    absent) and liveDoc.adoptedStyleSheets (author-origin rules after document CSS).
    if (liveDoc.documentElement && mirrorDoc.documentElement) {
        const root = mirrorDoc.documentElement
        const extraStyles = []
        const liveRootChildren = liveDoc.documentElement.children || []
        for (let i = 0; i < liveRootChildren.length; i++) {
            const el = liveRootChildren[i]
            if (!isStyleElement(el) || el.disabled || el.sheet?.disabled) continue
            const css = serializeStyleElementCss(el)
            if (css) extraStyles.push({ marker: 'root', css, media: el.getAttribute?.('media') || '' })
        }
        const adopted = liveDoc.adoptedStyleSheets
        if (adopted && adopted.length > 0) {
            for (let i = 0; i < adopted.length; i++) {
                const sheet = adopted[i]
                if (!sheet || sheet.disabled) continue
                const css = serializeStyleSheetRules(sheet)
                if (css) extraStyles.push({ marker: 'adopted', css, media: sheet.media?.mediaText || '' })
            }
        }

        const existingExtras = Array.from(root.children || []).filter(
            el => isStyleElement(el) && el.hasAttribute?.('data-lantern-cover-extra-style'),
        )
        const reused = new Set()
        const desiredExtras = []
        for (let i = 0; i < extraStyles.length; i++) {
            const entry = extraStyles[i]
            let target = existingExtras.find(
                el => !reused.has(el)
                    && el.getAttribute('data-lantern-cover-extra-style') === entry.marker
                    && (el.getAttribute('media') || '') === entry.media
                    && el.textContent === entry.css,
            )
            if (target) {
                reused.add(target)
            } else {
                target = mirrorDoc.createElement('style')
                target.setAttribute('data-lantern-cover-extra-style', entry.marker)
                if (entry.media) target.setAttribute('media', entry.media)
                target.textContent = entry.css
            }
            desiredExtras.push(target)
        }

        const desiredExtraSet = new Set(desiredExtras)
        for (let i = 0; i < existingExtras.length; i++) {
            if (!desiredExtraSet.has(existingExtras[i])) existingExtras[i].remove()
        }
        for (let i = desiredExtras.length - 1; i >= 0; i--) {
            const node = desiredExtras[i]
            const next = i + 1 < desiredExtras.length ? desiredExtras[i + 1] : null
            const afterBody = !mirrorDoc.body || precedesInDocument(mirrorDoc.body, node)
            const alreadyInOrder = node.parentNode === root
                && afterBody
                && (next === null || precedesInDocument(node, next))
            if (!alreadyInOrder) root.insertBefore(node, next)
        }
    }
}

export const syncDocumentBody = (liveDoc, mirrorDoc) => {
    if (!liveDoc?.body || !mirrorDoc?.body) return
    syncElementAttributes(liveDoc.body, mirrorDoc.body)
    const frag = mirrorDoc.createDocumentFragment()
    const children = liveDoc.body.childNodes || []
    for (let i = 0; i < children.length; i++) {
        const child = children[i]
        if (child.nodeType === 1 && String(child.localName || child.tagName || '').toLowerCase() === 'script') {
            continue
        }
        frag.appendChild(
            typeof mirrorDoc.importNode === 'function'
                ? mirrorDoc.importNode(child, true)
                : child.cloneNode(true),
        )
    }
    mirrorDoc.body.replaceChildren(frag)
    // Capture CSSOM insertRule() mutations on any <style> nested inside <body>.
    const liveBodyStyles = typeof liveDoc.body.querySelectorAll === 'function'
        ? liveDoc.body.querySelectorAll('style')
        : []
    if (liveBodyStyles.length > 0 && typeof mirrorDoc.body.querySelectorAll === 'function') {
        const mirrorBodyStyles = mirrorDoc.body.querySelectorAll('style')
        const count = Math.min(liveBodyStyles.length, mirrorBodyStyles.length)
        for (let i = 0; i < count; i++) {
            const liveStyle = liveBodyStyles[i]
            const mirrorStyle = mirrorBodyStyles[i]
            const css = serializeStyleElementCss(liveStyle)
            if (mirrorStyle.textContent !== css) mirrorStyle.textContent = css
            mirrorStyle.disabled = Boolean(liveStyle.disabled || liveStyle.sheet?.disabled)
        }
    }
}

export const syncCoverMirrorDocument = (liveDoc, mirrorDoc) => {
    if (!liveDoc || !mirrorDoc) return
    syncElementAttributes(liveDoc.documentElement, mirrorDoc.documentElement)
    syncDocumentStyles(liveDoc, mirrorDoc)
    syncDocumentBody(liveDoc, mirrorDoc)
}

export const computeMirrorStyleFingerprint = (liveDoc, pageCount = 0, expandedSize = 0) => {
    if (!liveDoc) return ''
    const parts = [`p:${pageCount}`, `w:${expandedSize}`]
    const appendSheetToken = sheet => {
        if (!sheet) {
            parts.push('0:0:0')
            return
        }
        const disabled = sheet.disabled ? 1 : 0
        const css = serializeStyleSheetRules(sheet)
        if (css === null) {
            parts.push(`x:0:${disabled}`)
            return
        }
        parts.push(`${sheet.cssRules?.length ?? 0}:${hashMirrorString(css)}:${disabled}`)
    }
    try {
        const sheets = liveDoc.styleSheets
        if (sheets) {
            parts.push(`s:${sheets.length}`)
            for (let i = 0; i < sheets.length; i++) appendSheetToken(sheets[i])
        }
    } catch {}
    try {
        const adopted = liveDoc.adoptedStyleSheets
        if (adopted) {
            parts.push(`a:${adopted.length}`)
            for (let i = 0; i < adopted.length; i++) appendSheetToken(adopted[i])
        }
    } catch {}
    return parts.join('|')
}

// LANTERN: pure page-snap resolution shared by `Paginator#snap` and tests.
// Accounts for any compositor drag offset (`dragOffset`, positive = forward),
// honors the active turn profile's distance threshold & flick velocity,
// ignores non-finite velocity (e.g. identical touchmove timestamps with dt=0),
// and clamps one swipe to at most one page from `startPage`.
export const resolveSnapPage = ({ start, end, size, min, max, dragOffset = 0, velocity = 0, rtl = false, startPage = null, turnStyle = 'slide' }) => {
    if (!(size > 0)) return Number.isFinite(startPage) ? startPage : 0
    const profile = getPageTurnProfile(turnStyle)
    const v = Number.isFinite(velocity) ? velocity : 0
    const basePage = Number.isFinite(startPage)
        ? startPage
        : Math.floor(((start + end) / 2) / size)
    const minPage = Math.floor(min / size)
    const maxPage = Math.floor(max / size)
    const signedDrag = rtl ? -dragOffset : dragOffset
    const signedVelocity = rtl ? -v : v
    const fraction = signedDrag / size
    let step = 0
    if (Math.abs(fraction) >= profile.threshold) {
        step = Math.sign(fraction)
    } else if (Math.abs(signedVelocity) >= profile.flickVelocity) {
        step = Math.sign(signedVelocity)
    }
    let page = basePage + step
    page = Math.max(minPage, Math.min(maxPage, page))
    if (Number.isFinite(startPage)) page = Math.max(startPage - 1, Math.min(startPage + 1, page))
    return page
}

// LANTERN: how far the reader has pushed past either end of a section in
// scrolled flow. Only a sustained push counts: the tail of a fling that lands
// on the end adds little, and a pause of 400ms or a turn back starts over, so
// reaching the end never jumps on by itself. DOM-free, so it can be tested.
export class EdgePull {
    #total = 0
    #at = -Infinity
    /** Returns 1 / -1 once the push past the end / start is far enough, else 0. */
    push(delta, { atStart, atEnd, hasPrev, hasNext, threshold, now }) {
        const dir = delta > 0 ? 1 : delta < 0 ? -1 : 0
        if (!dir || !(dir > 0 ? atEnd && hasNext : atStart && hasPrev)) {
            this.#total = 0
            return 0
        }
        if (now - this.#at > 400 || Math.sign(this.#total) !== dir) this.#total = 0
        this.#at = now
        this.#total += delta
        if (Math.abs(this.#total) < threshold) return 0
        this.#total = 0
        return dir
    }
}

// LANTERN: where a navigation lands in the section it opened. A location made
// against another copy of the book (a re-conversion, another device's file)
// can name a section that is still there but nodes inside it that are not,
// and resolving it throws (Range.setStart on a missing node). That used to
// fail the navigation with the section already on screen and no `relocate`,
// so a saved position opened to an error page every time. The section's start
// is the nearest place that still exists; `onStale` hears about the miss.
export const anchorTarget = (anchor, doc, onStale) => {
    if (typeof anchor !== 'function') return anchor ?? 0
    try {
        return anchor(doc) ?? 0
    } catch (error) {
        onStale?.(error)
        return 0
    }
}

// LANTERN: keeps the section after the one on screen loaded ahead of time, so
// turning past a chapter's last page does not wait for it to be unzipped and
// rewritten into a blob first. One section at most: `settle` is called after
// each section is shown, with the section after it (or null). The paginator
// takes the prefetched load (`take`) instead of loading the section again, so
// each section is still loaded once and unloaded once (the EPUB loader
// counts references per file). A prefetch the reader did not use is unloaded
// once its load has finished, so a load still in flight is never orphaned.
export const createSectionPrefetch = ({ load, unload }) => {
    let held = null
    let closed = false
    const release = () => {
        if (!held) return
        const { index, promise } = held
        held = null
        promise.then(() => unload(index), () => {})
    }
    return {
        settle(next) {
            // A section still opening when the book closed prefetches nothing.
            if (closed || (held && held.index === next)) return
            release()
            if (next == null) return
            const entry = { index: next, promise: null }
            entry.promise = Promise.resolve().then(() => load(next))
            entry.promise.catch(() => {
                if (held === entry) held = null
            })
            held = entry
        },
        // The load for `index`, if it was prefetched; the caller now owns it.
        take(index) {
            if (!held || held.index !== index) return null
            const { promise } = held
            held = null
            return promise
        },
        // The paginator is going away: give back what it did not show.
        clear() {
            closed = true
            release()
        },
        get held() {
            return held?.index ?? null
        },
    }
}

// LANTERN: where to pin the outgoing chapter's view while the next chapter
// loads underneath it, and what part of it to keep showing. All rects are
// viewport rects: the view element (`view`), the scrolling container
// (`port`), and the positioned wrapper that will hold the pinned view
// (`wrap`). The view stays where it is on screen, cut down to the page in
// view, so neither the blank edge page nor its neighbours slide in with it.
export const computeHeldViewBox = ({ view, port, wrap }) => ({
    left: view.left - wrap.left,
    top: view.top - wrap.top,
    width: view.width,
    height: view.height,
    clip: {
        left: Math.max(0, port.left - view.left),
        right: Math.max(0, view.left + view.width - (port.left + port.width)),
    },
})

export class PageTurnQueue {
    #tail
    run(task) {
        const previous = this.#tail
        let current
        if (previous) current = previous.catch(() => {}).then(task)
        else try {
            current = Promise.resolve(task())
        } catch (error) {
            current = Promise.reject(error)
        }
        this.#tail = current
        current.then(() => {
            if (this.#tail === current) this.#tail = null
        }, () => {
            if (this.#tail === current) this.#tail = null
        })
        return current
    }
}

// Fallback for when an iframe's 'load' event never fires because a
// sub-resource stalls. Generous enough not to pre-empt legitimately slow
// first sections, well under any typical consumer-side init timeout.
const IFRAME_LOAD_TIMEOUT = 15000

const debounce = (f, wait, immediate) => {
    let timeout
    return (...args) => {
        const later = () => {
            timeout = null
            if (!immediate) f(...args)
        }
        const callNow = immediate && !timeout
        if (timeout) clearTimeout(timeout)
        timeout = setTimeout(later, wait)
        if (callNow) f(...args)
    }
}

const lerp = (min, max, x) => x * (max - min) + min
const easeOutQuad = x => 1 - (1 - x) * (1 - x)
const animate = (a, b, duration, ease, render) => new Promise(resolve => {
    let start
    const step = now => {
        if (document.hidden) {
            render(lerp(a, b, 1))
            return resolve()
        }
        start ??= now
        const fraction = Math.min(1, (now - start) / duration)
        render(lerp(a, b, ease(fraction)))
        if (fraction < 1) requestAnimationFrame(step)
        else resolve()
    }
    if (document.hidden) {
        render(lerp(a, b, 1))
        return resolve()
    }
    requestAnimationFrame(step)
})

// collapsed range doesn't return client rects sometimes (or always?)
// try make get a non-collapsed range or element
const uncollapse = range => {
    if (!range?.collapsed) return range
    const { endOffset, endContainer } = range
    if (endContainer.nodeType === 1) {
        const node = endContainer.childNodes[endOffset]
        if (node?.nodeType === 1) return node
        return endContainer
    }
    if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1)
    else if (endOffset > 1) range.setStart(endContainer, endOffset - 1)
    else return endContainer.parentNode
    return range
}

// Lantern: the measuring below reuses two scratch Ranges instead of building
// two new ones per bisection step. A Range stays registered with its document
// until it is collected, and the browser updates every registered Range on
// each DOM change, so a page turn used to leave dozens behind that slowed the
// next word-mark repaint. Only the Range `getVisibleRange` returns is new.
const setRange = (range, node, start, end = start) => {
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
}

// use binary search to find an offset value in a text node
const bisectNode = (doc, node, cb, start = 0, end = node.nodeValue.length,
    a = doc.createRange(), b = doc.createRange()) => {
    if (end - start === 1) {
        const result = cb(setRange(a, node, start), setRange(b, node, end))
        return result < 0 ? start : end
    }
    const mid = Math.floor(start + (end - start) / 2)
    const result = cb(setRange(a, node, start, mid), setRange(b, node, mid, end))
    return result < 0 ? bisectNode(doc, node, cb, start, mid, a, b)
        : result > 0 ? bisectNode(doc, node, cb, mid, end, a, b) : mid
}

const { SHOW_ELEMENT, SHOW_TEXT, SHOW_CDATA_SECTION,
    FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter

const filter = SHOW_ELEMENT | SHOW_TEXT | SHOW_CDATA_SECTION

// needed cause there seems to be a bug in `getBoundingClientRect()` in Firefox
// where it fails to include rects that have zero width and non-zero height
// (CSSOM spec says "rectangles [...] of which the height or width is not zero")
// which makes the visible range include an extra space at column boundaries
const getBoundingClientRect = target => {
    let top = Infinity, right = -Infinity, left = Infinity, bottom = -Infinity
    for (const rect of target.getClientRects()) {
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
    }
    return new DOMRect(left, top, right - left, bottom - top)
}

const getVisibleRange = (doc, start, end, mapRect) => {
    // Lantern: one scratch Range measures every text node (see `setRange`).
    const probe = doc.createRange()
    // first get all visible nodes
    const acceptNode = node => {
        const name = node.localName?.toLowerCase()
        // ignore all scripts, styles, and their children
        if (name === 'script' || name === 'style') return FILTER_REJECT
        if (node.nodeType === 1) {
            const { left, right } = mapRect(node.getBoundingClientRect())
            // no need to check child nodes if it's completely out of view
            if (right < start || left > end) return FILTER_REJECT
            // elements must be completely in view to be considered visible
            // because you can't specify offsets for elements
            if (left >= start && right <= end) return FILTER_ACCEPT
            // TODO: it should probably allow elements that do not contain text
            // because they can exceed the whole viewport in both directions
            // especially in scrolled mode
        } else {
            // ignore empty text nodes
            if (!node.nodeValue?.trim()) return FILTER_SKIP
            // create range to get rect
            probe.selectNodeContents(node)
            const { left, right } = mapRect(probe.getBoundingClientRect())
            // it's visible if any part of it is in view
            if (right >= start && left <= end) return FILTER_ACCEPT
        }
        return FILTER_SKIP
    }
    const walker = doc.createTreeWalker(doc.body, filter, { acceptNode })
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode())
        nodes.push(node)

    // we're only interested in the first and last visible nodes
    const from = nodes[0] ?? doc.body
    const to = nodes[nodes.length - 1] ?? from

    // find the offset at which visibility changes
    // The Range this returns doubles as the second scratch Range until then.
    const range = doc.createRange()
    const startOffset = from.nodeType === 1 ? 0
        : bisectNode(doc, from, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < start && q.left > start) return 0
            return q.left > start ? -1 : 1
        }, 0, from.nodeValue.length, probe, range)
    const endOffset = to.nodeType === 1 ? 0
        : bisectNode(doc, to, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < end && q.left > end) return 0
            return q.left > end ? -1 : 1
        }, 0, to.nodeValue.length, probe, range)

    range.setStart(from, startOffset)
    range.setEnd(to, endOffset)
    return range
}

const selectionIsBackward = sel => {
    const range = document.createRange()
    range.setStart(sel.anchorNode, sel.anchorOffset)
    range.setEnd(sel.focusNode, sel.focusOffset)
    return range.collapsed
}

const setSelectionTo = (target, collapse) => {
    let range
    if (target.startContainer) range = target.cloneRange()
    else if (target.nodeType) {
        range = document.createRange()
        range.selectNode(target)
    }
    if (range) {
        const sel = range.startContainer.ownerDocument.defaultView.getSelection()
        if (sel) {
            sel.removeAllRanges()
            if (collapse === -1) range.collapse(true)
            else if (collapse === 1) range.collapse()
            sel.addRange(range)
        }
    }
}

const getDirection = doc => {
    const { defaultView } = doc
    const { writingMode, direction } = defaultView.getComputedStyle(doc.body)
    const vertical = writingMode === 'vertical-rl'
        || writingMode === 'vertical-lr'
    const rtl = doc.body.dir === 'rtl'
        || direction === 'rtl'
        || doc.documentElement.dir === 'rtl'
    return { vertical, rtl }
}

const getBackground = doc => {
    const bodyStyle = doc.defaultView.getComputedStyle(doc.body)
    return bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
        && bodyStyle.backgroundImage === 'none'
        ? doc.defaultView.getComputedStyle(doc.documentElement).background
        : bodyStyle.background
}

const makeMarginals = (length, part) => Array.from({ length }, () => {
    const div = document.createElement('div')
    const child = document.createElement('div')
    div.append(child)
    child.setAttribute('part', part)
    return div
})

const setStylesImportant = (el, styles) => {
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v, 'important')
}

class View {
    #observer = new ResizeObserver(() => this.expand())
    #element = document.createElement('div')
    #iframe = document.createElement('iframe')
    #contentRange = document.createRange()
    #overlayer
    #vertical = false
    #rtl = false
    #column = true
    #size
    #layout = {}
    constructor({ container, onExpand }) {
        this.container = container
        this.onExpand = onExpand
        this.#iframe.setAttribute('part', 'filter')
        this.#element.append(this.#iframe)
        Object.assign(this.#element.style, {
            boxSizing: 'content-box',
            position: 'relative',
            overflow: 'hidden',
            flex: '0 0 auto',
            width: '100%', height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
        })
        Object.assign(this.#iframe.style, {
            overflow: 'hidden',
            border: '0',
            display: 'none',
            width: '100%', height: '100%',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        this.#iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        this.#iframe.setAttribute('scrolling', 'no')
    }
    get element() {
        return this.#element
    }
    get document() {
        return this.#iframe.contentDocument
    }
    async load(src, afterLoad, beforeRender) {
        if (typeof src !== 'string') throw new Error(`${src} is not string`)
        return new Promise((resolve, reject) => {
            let settled = false
            let timer = 0
            const finish = doc => {
                if (settled) return
                settled = true
                if (timer) clearTimeout(timer)
                // A loaded frame whose document is inaccessible or empty (the
                // embedder's CSP/origin rules refused the navigation and left
                // a substitute document) can never render. Fail fast with a
                // clear code rather than stranding this promise until the
                // consumer's outer timeout.
                if (!doc?.body) {
                    reject(new Error('IFRAME_DOCUMENT_INACCESSIBLE'))
                    return
                }
                try {
                    afterLoad?.(doc)

                    // it needs to be visible for Firefox to get computed style
                    this.#iframe.style.display = 'block'
                    const { vertical, rtl } = getDirection(doc)
                    const background = getBackground(doc)
                    this.#iframe.style.display = 'none'

                    this.#vertical = vertical
                    this.#rtl = rtl

                    this.#contentRange.selectNodeContents(doc.body)
                    const layout = beforeRender?.({ vertical, rtl, background })
                    this.#iframe.style.display = 'block'
                    this.render(layout)
                    this.#observer.observe(doc.body)

                    // the resize observer above doesn't work in Firefox
                    // (see https://bugzilla.mozilla.org/show_bug.cgi?id=1832939)
                    // until the bug is fixed we can at least account for font load
                    doc.fonts.ready.then(() => this.expand())

                    resolve()
                } catch (error) {
                    // Nothing above may strand the promise: surface render
                    // failures to the caller instead of hanging forever.
                    reject(error)
                }
            }
            const onLoad = () => {
                const doc = this.document
                // A newly connected iframe can emit its initial about:blank
                // load after this listener is installed. It is not the chapter.
                if (!isTargetFrameDocument(doc, this.#iframe.src)) return
                this.#iframe.removeEventListener('load', onLoad)
                finish(doc)
            }
            this.#iframe.addEventListener('load', onLoad)
            // A stalled sub-resource (e.g. an image whose blob URL never
            // resolves) can keep the iframe 'load' event from ever firing,
            // which hangs view.init() until the consumer's outer timeout kills
            // the whole reader (surfaced as READER_INIT_TIMEOUT). The document
            // itself is parsed well before its sub-resources settle, so fall
            // back to rendering the already-parsed DOM after a grace period —
            // the resize observer above still repaints once slow resources
            // eventually load. If even parsing never produced a <body>, leave
            // the promise pending and let the consumer's timeout handle it.
            timer = setTimeout(() => {
                const doc = this.document
                if (isTargetFrameDocument(doc, this.#iframe.src)) finish(doc)
            }, IFRAME_LOAD_TIMEOUT)
            this.#iframe.src = src
        })
    }
    render(layout) {
        if (!layout) return
        // Lantern: a resize can land while the section is still loading, when
        // the iframe's document has a root but no body yet (seen on Android
        // WebView: "Cannot destructure property 'style' of 'el' as it is
        // null"). Keep the layout; load() renders once the body is there.
        if (!this.document?.body) {
            this.#layout = layout
            return
        }
        this.#column = layout.flow !== 'scrolled'
        this.#layout = layout
        if (this.#column) this.columnize(layout)
        else this.scrolled(layout)
    }
    scrolled({ gap, columnWidth }) {
        const vertical = this.#vertical
        const doc = this.document
        if (!doc) return
        doc.documentElement.removeAttribute(SINGLE_IMAGE_ATTR)
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'padding': vertical ? `${gap}px 0` : `0 ${gap}px`,
            'column-width': 'auto',
            'height': 'auto',
            'width': 'auto',
        })
        setStylesImportant(doc.body, {
            [vertical ? 'max-height' : 'max-width']: `${columnWidth}px`,
            'margin': 'auto',
        })
        this.setImageSize()
        this.expand()
    }
    columnize({ width, height, gap, columnWidth }) {
        const vertical = this.#vertical
        this.#size = vertical ? height : width

        const doc = this.document
        const { isSingleImage, hasCaption } = vertical
            ? { isSingleImage: false, hasCaption: false }
            : inspectSingleImageDocument(doc)
        if (isSingleImage) doc.documentElement.setAttribute(SINGLE_IMAGE_ATTR, '')
        else doc.documentElement.removeAttribute(SINGLE_IMAGE_ATTR)
        const effectiveColumnWidth = computeColumnizeWidth({
            width,
            gap,
            columnWidth,
            singleImage: isSingleImage,
            vertical,
        })
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${effectiveColumnWidth}px`,
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            'width': `${width}px`,
            'height': `${height}px`,
            'padding': vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            // force wrap long words
            'overflow-wrap': 'break-word',
            // reset some potentially problematic props
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            // fix glyph clipping in WebKit
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
        })
        this.setImageSize({ hasCaption: isSingleImage && hasCaption })
        this.expand()
    }
    setImageSize({ hasCaption = false } = {}) {
        const { width, height, flow } = this.#layout
        const vertical = this.#vertical
        const doc = this.document
        const isScrolled = flow === 'scrolled'
        const captionAllowance = hasCaption ? 40 : 0
        const maxBlockExtent = computePaginatedImageMaxExtent(height, captionAllowance)
        const maxVerticalWidth = computePaginatedImageMaxExtent(width)
        for (const el of doc.body.querySelectorAll('img, svg, video')) {
            // preserve max size if they are already set
            const { maxHeight, maxWidth } = doc.defaultView.getComputedStyle(el)
            setStylesImportant(el, {
                // In scrolled mode, don't constrain height — let images flow naturally
                'max-height': isScrolled
                    ? 'none'
                    : vertical
                        ? (maxHeight !== 'none' && maxHeight !== '0px' ? maxHeight : '100%')
                        : `${maxBlockExtent}px`,
                'max-width': vertical
                    ? `${maxVerticalWidth}px`
                    : (maxWidth !== 'none' && maxWidth !== '0px' ? maxWidth : '100%'),
                'object-fit': 'contain',
                'page-break-inside': 'avoid',
                'break-inside': 'avoid',
                'box-sizing': 'border-box',
            })
        }
    }
    expand() {
        if (!this.document) return
        const { documentElement } = this.document
        if (this.#column) {
            const side = this.#vertical ? 'height' : 'width'
            const otherSide = this.#vertical ? 'width' : 'height'
            const contentRect = this.#contentRange.getBoundingClientRect()
            const rootRect = documentElement.getBoundingClientRect()
            // offset caused by column break at the start of the page
            // which seem to be supported only by WebKit and only for horizontal writing
            const hasContentBox = contentRect.width > 0 || contentRect.height > 0
            const contentStart = !hasContentBox || this.#vertical ? 0
                : this.#rtl ? rootRect.right - contentRect.right : contentRect.left - rootRect.left
            const contentSize = hasContentBox ? contentStart + contentRect[side] : 0
            const pageCount = computeExpandedPageCount(contentSize, this.#size)
            const expandedSize = pageCount * this.#size
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize + this.#size * 2}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            documentElement.style[side] = `${this.#size}px`
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = this.#vertical ? '0' : `${this.#size}px`
                this.#overlayer.element.style.top = this.#vertical ? `${this.#size}px` : '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        } else {
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'
            const contentSize = documentElement.getBoundingClientRect()[side]
            const expandedSize = contentSize
            const { margin } = this.#layout
            const padding = this.#vertical ? `0 ${margin}px` : `${margin}px 0`
            this.#element.style.padding = padding
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = padding
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        }
        this.onExpand()
    }
    set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
    }
    get overlayer() {
        return this.#overlayer
    }
    destroy() {
        if (this.document) this.#observer.unobserve(this.document.body)
    }
}

// NOTE: everything here assumes the so-called "negative scroll type" for RTL
export class Paginator extends HTMLElement {
    static observedAttributes = [
        'flow', 'gap', 'margin',
        'max-inline-size', 'max-block-size', 'max-column-count',
        'resize-dragging', 'turn-style', 'scroll-snap', 'animated',
    ]
    #root = this.attachShadow({ mode: 'closed' })
    #resizeTimeout = 0
    #settleScrollAnim = null
    #dragOffset = 0
    #pendingDragRaf = 0
    #pendingDragOffset = null
    #lockedStride = 0
    #programmaticScroll = false
    #scrollSnapActive = false
    #snapTrack = null
    #snapTrackKey = ''
    #snapSettleTimer = 0
    #snapTouchActive = false
    #snapScrollDirty = false
    #snapProgrammaticAnim = false
    #snapExpectedOffset = null
    #snapIgnoreUntil = -Infinity
    #snapHold = null
    #snapLanding = null
    #pendingAfterScrollRaf = 0
    #pendingAfterScrollReason = null
    #sectionSrc = null
    #lastLayout = null
    #lastRenderedWrapSize = null
    #coverLayer
    #coverClip
    #coverTrack
    #coverShadow
    #seamShadow
    #coverDim
    #curlUnderMarginals
    #curlUnderHeaderRow
    #curlUnderHeader
    #curlUnderLeftIcon
    #curlUnderRightIcon
    #curlUnderFooter
    #curlUnderShadow
    #curlUnderShadowBar
    #curlSheetTop
    #curlTopMarginals
    #curlTopHeaderRow
    #curlTopHeader
    #curlTopLeftIcon
    #curlTopRightIcon
    #curlTopFooter
    #curlInnerCrease
    #curlInnerCreaseBar
    #curlFlapShadowWrap
    #curlFlapShadow
    #curlFlap
    #curlFlapSurface
    #curlFlapBleed
    #curlBleedHeaderRow
    #curlBleedHeader
    #curlBleedLeftIcon
    #curlBleedRightIcon
    #curlBleedContentBox
    #curlBleedTrack
    #curlBleedFooter
    #curlFlapLighting
    #curlBleedIframe = null
    #curlBleedIframeSrc = null
    #curlBleedReady = false
    #curlPalette = null
    #activeCurlYRatio = null
    #curlActive = false
    // LANTERN: after a curl lands on a new page the outer footer still
    // carries the old page's numbers until the host hears `relocate` and
    // re-renders. Until then `#curl-under-marginals` stays up holding the
    // landed page's printed footer and `curl-state` stays active, so the
    // corner never flicks new -> old -> new. `{ timer, relocated }` while held.
    #curlMarginalHold = null
    #curlHoldDir = 0
    #sheetMetrics = null
    #sheetMarginals = {
        header: '',
        footerCurrent: '',
        footerNext: '',
        footerPrev: '',
        narrow: false,
        showIcons: false,
        leftIconKind: 'arrow',
        aiActive: false,
        accentColor: '',
        accentBgColor: '',
        onAccentColor: '',
        topSafe: '',
        bottomSafe: '',
        textColor: '',
        hidden: false,
    }
    #coverIframe = null
    #coverIframeSrc = null
    #coverReady = false
    #coverDirty = true
    #coverFingerprint = ''
    #coverOverlayer = null
    #coverOverlayerToken = ''
    #coverObserver = null
    #coverObservedDoc = null
    #coverSyncToken = 0
    #coverSyncRaf = 0
    #boundTouchMove = null
    #touchMoveDocs = new Set()
    #onWindowBlur = null
    #onVisibilityChange = null
    #onPointerCancelBound = null
    #onPinchGestureBound = null
    #observer = new ResizeObserver(() => {
        // During panel drag resize, skip intermediate renders entirely;
        // we'll get one final render when the drag ends via attributeChangedCallback.
        if (this.hasAttribute('resize-dragging')) return
        if (!this.#view) return
        if (this.#lastRenderedWrapSize) {
            const { width, height } = this.#boxOf(this.#containerWrap)
            if (!hasContainerWrapResized(this.#lastRenderedWrapSize, { width, height })) {
                clearTimeout(this.#resizeTimeout)
                this.#resizeTimeout = 0
                return
            }
        }
        // Cancel any active drag/animation immediately on viewport resize or
        // orientation change so a half-turned page never lingers during debounce.
        if (!this.scrolled && (this.#touchScrolled || this.#dragOffset !== 0 || this.#settleScrollAnim)) {
            this.snapToAlignedPage()
        }
        // Debounce: wait until resizing settles before re-rendering
        clearTimeout(this.#resizeTimeout)
        this.#resizeTimeout = setTimeout(() => {
            this.#resizeTimeout = 0
            this.render()
        }, 150)
    })
    #top
    #background
    #containerWrap
    #container
    #header
    #footer
    #view
    #vertical = false
    #rtl = false
    #margin = 0
    #index = -1
    #anchor = 0 // anchor view to a fraction (0-1), Range, or Element
    // LANTERN: when the last anchoring scroll happened (performance.now()),
    // not a flag. A flag waited for "the next scroll event" to clear it, and
    // when navigation landed where the container already was (a section opened
    // at its top) no scroll event came — so the reader's own first scroll was
    // the one swallowed, and its position never reached `relocate`.
    #justAnchored = -Infinity
    // LANTERN: scrolled flow joins sections end to end — pushing past the end
    // of one (wheel, trackpad or finger) opens the next at its top, and past
    // the start opens the previous one at its end. How far the push has gone.
    #edgePull = new EdgePull()
    #locked = false // while true, prevent any further navigation
    // LANTERN: set by `finishTurn()` — the reader pressed again before this
    // turn landed, so it lands without animating. Cleared as each turn starts.
    #finishRequested = false
    #turnQueue = new PageTurnQueue()
    // LANTERN: the next chapter, loaded before the reader reaches it.
    #sectionPrefetch = createSectionPrefetch({
        load: index => this.sections[index]?.load?.(),
        unload: index => this.sections[index]?.unload?.(),
    })
    // LANTERN: the outgoing chapter's view, pinned on screen across a
    // chapter-boundary turn until the next one is laid out (`#holdOutgoingView`).
    #heldView = null
    // LANTERN: a new section's document is loading or laying out (`#displaySection`).
    #sectionLoading = false
    #styles
    #styleMap = new WeakMap()
    #mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    #mediaQueryListener
    #scrollBounds
    #touchState
    #touchScrolled
    #lastVisibleRange
    #lastRelocate
    constructor() {
        super()
        this.#root.innerHTML = `<style>
        :host {
            display: block;
            container-type: size;
        }
        :host, #top {
            box-sizing: border-box;
            position: relative;
            overflow: hidden;
            width: 100%;
            height: 100%;
        }
        #top {
            --_gap: 7%;
            --_margin: 48px;
            --_margin-top: var(--lantern-sheet-inset-top, var(--_margin));
            --_margin-bottom: var(--lantern-sheet-inset-bottom, var(--_margin));
            --_max-inline-size: 720px;
            --_max-block-size: 1440px;
            --_max-column-count: 2;
            --_max-column-count-portrait: 1;
            --_max-column-count-spread: var(--_max-column-count);
            --_half-gap: calc(var(--_gap) / 2);
            --_max-width: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            --_max-height: var(--_max-block-size);
            display: grid;
            grid-template-columns:
                minmax(var(--_half-gap), 1fr)
                var(--_half-gap)
                minmax(0, calc(var(--_max-width) - var(--_gap)))
                var(--_half-gap)
                minmax(var(--_half-gap), 1fr);
            grid-template-rows:
                minmax(var(--_margin-top), 1fr)
                minmax(0, var(--_max-height))
                minmax(var(--_margin-bottom), 1fr);
            &.vertical {
                --_max-column-count-spread: var(--_max-column-count-portrait);
                --_max-width: var(--_max-block-size);
                --_max-height: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            }
            @container (orientation: portrait) {
                & {
                    --_max-column-count-spread: var(--_max-column-count-portrait);
                }
                &.vertical {
                    --_max-column-count-spread: var(--_max-column-count);
                }
            }
        }
        #background {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
        }
        #container-wrap {
            grid-column: 2 / 5;
            grid-row: 2;
            position: relative;
            overflow: hidden;
        }
        #container {
            width: 100%;
            height: 100%;
            overflow: hidden;
            overscroll-behavior-x: none;
        }
        @media (pointer: coarse) {
            :host, #top, #container {
                touch-action: pan-x pan-y;
            }
        }
        #top, #container {
            touch-action: pan-y;
        }
        #top.vertical, #top.vertical #container {
            touch-action: pan-x;
        }
        :host([flow="scrolled"]) #top,
        :host([flow="scrolled"]) #top #container {
            touch-action: auto;
        }
        @media (pointer: coarse) {
            :host([flow="scrolled"]) #top,
            :host([flow="scrolled"]) #top #container {
                touch-action: pan-x pan-y;
            }
        }
        :host([flow="scrolled"]) #container-wrap {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            /* LANTERN: apply the edge fade mask on the non-scrolling wrapper
               instead of the scrollport itself so iOS WebKit keeps native
               hardware momentum scrolling. */
            --_edge-fade: var(--lantern-scroll-edge-fade, 20px);
            -webkit-mask-image: linear-gradient(transparent, #000 var(--_edge-fade), #000 calc(100% - var(--_edge-fade)), transparent);
            mask-image: linear-gradient(transparent, #000 var(--_edge-fade), #000 calc(100% - var(--_edge-fade)), transparent);
        }
        :host([flow="scrolled"]) #container {
            overflow: auto;
            -webkit-overflow-scrolling: touch;
        }
        :host([data-scroll-snap-active]) #top,
        :host([data-scroll-snap-active]) #top #container {
            touch-action: pan-x;
        }
        :host([data-scroll-snap-active]) #container {
            position: relative;
            overflow-x: auto;
            overflow-y: hidden;
            scroll-snap-type: x mandatory;
            -webkit-overflow-scrolling: touch;
            overscroll-behavior-x: none;
            scrollbar-width: none;
            -ms-overflow-style: none;
        }
        :host([data-scroll-snap-active]) #container::-webkit-scrollbar {
            display: none;
            width: 0;
            height: 0;
        }
        :host([data-scroll-snap-active][data-scroll-snap-holding]) #container,
        :host([data-scroll-snap-active][data-scroll-snap-selecting]) #container {
            overflow-x: hidden;
            scroll-snap-type: none;
        }
        #snap-track {
            display: none;
        }
        :host([data-scroll-snap-active]) #snap-track {
            position: absolute;
            top: 0;
            left: 0;
            height: 100%;
            display: flex;
            flex-direction: row;
            pointer-events: none;
            z-index: 0;
            contain: layout style;
        }
        .lantern-snap-slot {
            flex: 0 0 auto;
            height: 100%;
            pointer-events: none;
        }
        .lantern-snap-slot[data-snap="1"] {
            scroll-snap-align: start;
            scroll-snap-stop: always;
        }
        #seam-shadow {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            width: 20px;
            pointer-events: none;
            opacity: 0;
            z-index: 2;
            will-change: transform, opacity;
            background: linear-gradient(to right, rgba(45, 32, 14, 0.14), transparent);
        }
        /* LANTERN: the under-page's dimming during a cover turn. A black sheet
           whose opacity is 1 - b draws exactly what brightness(b) drew on
           #container, but as an opacity on its own small layer: WebKit
           animates it on the compositor instead of re-filtering the whole
           multi-page column strip on every frame. */
        #cover-dim {
            position: absolute;
            inset: 0;
            background: #000;
            opacity: 0;
            pointer-events: none;
            z-index: 3;
        }
        #cover-layer {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            right: 0;
            pointer-events: none;
            visibility: hidden;
            overflow: visible;
            z-index: 4;
            will-change: transform, clip-path;
        }
        #cover-clip {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            right: 0;
            overflow: hidden;
            background: transparent;
        }
        #cover-track {
            position: relative;
            height: 100%;
            will-change: transform;
        }
        #cover-shadow {
            position: absolute;
            top: 0;
            bottom: 0;
            right: -24px;
            width: 24px;
            pointer-events: none;
            opacity: 0;
            will-change: opacity;
            background: linear-gradient(to right, rgba(45, 32, 14, 0.18), transparent);
        }
        #curl-under-marginals,
        #curl-under-shadow,
        #curl-sheet-top,
        #curl-inner-crease,
        #curl-flap-shadow-wrap,
        #curl-flap {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            right: 0;
            pointer-events: none;
            visibility: hidden;
            overflow: hidden;
        }
        #curl-under-marginals {
            z-index: 1;
        }
        #curl-under-shadow {
            z-index: 2;
        }
        #curl-under-shadow-bar {
            position: absolute;
            top: 0;
            left: 0;
            transform-origin: 0 50%;
            opacity: 0;
            will-change: transform, opacity;
        }
        #curl-sheet-top {
            z-index: 3;
            will-change: clip-path;
        }
        #curl-top-marginals {
            position: absolute;
            top: 0;
            bottom: 0;
            left: 0;
            right: 0;
            pointer-events: none;
        }
        #curl-inner-crease {
            z-index: 5;
            will-change: clip-path;
        }
        #curl-inner-crease-bar {
            position: absolute;
            top: 0;
            left: 0;
            transform-origin: 100% 50%;
            opacity: 0;
            will-change: transform, opacity;
        }
        #curl-flap-shadow-wrap {
            z-index: 6;
        }
        #curl-flap-shadow {
            position: absolute;
            top: 0;
            left: 0;
            transform-origin: 100% 0%;
            opacity: 0;
            will-change: transform, opacity;
        }
        #curl-flap {
            z-index: 7;
            will-change: clip-path;
        }
        #curl-flap-surface {
            position: absolute;
            top: 0;
            left: 0;
            z-index: 1;
            transform-origin: 100% 50%;
            will-change: transform;
        }
        #curl-flap-bleed {
            position: absolute;
            top: 0;
            left: 0;
            z-index: 2;
            pointer-events: none;
            overflow: hidden;
            transform-origin: 0 0;
            will-change: transform;
        }
        #curl-bleed-content-box {
            position: absolute;
            overflow: hidden;
            pointer-events: none;
        }
        #curl-bleed-track {
            position: relative;
            height: 100%;
            will-change: transform;
        }
        #curl-flap-lighting {
            position: absolute;
            top: 0;
            left: 0;
            z-index: 3;
            pointer-events: none;
            transform-origin: 100% 50%;
            will-change: transform;
        }
        .curl-sheet-header,
        .curl-sheet-footer {
            position: absolute;
            left: 0;
            right: 0;
            display: flex;
            align-items: center;
            box-sizing: border-box;
            pointer-events: none;
            user-select: none;
            font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, sans-serif);
            font-size: 12px;
            line-height: 16px;
            color: var(--color-text-muted, rgba(113, 113, 123, 0.9));
        }
        .curl-sheet-header {
            top: 0;
            justify-content: center;
            text-align: center;
            gap: 4px;
            padding-top: var(--_sheet-safe-top, 0px);
            padding-left: 4px;
            padding-right: 4px;
            height: calc(var(--_sheet-safe-top, 0px) + var(--_sheet-header-row, 40px));
        }
        .curl-sheet-header-icon {
            display: none;
            place-items: center;
            width: 40px;
            height: 40px;
            flex: 0 0 40px;
            border-radius: 9999px;
        }
        .curl-sheet-header[data-show-icons="1"] .curl-sheet-header-icon {
            display: grid;
        }
        .curl-sheet-header-icon svg {
            display: block;
            width: 20px;
            height: 20px;
        }
        .curl-sheet-footer {
            bottom: 0;
            justify-content: flex-start;
            text-align: left;
            font-variant-numeric: tabular-nums;
            padding-bottom: var(--_sheet-safe-bottom, 8px);
            padding-left: var(--_sheet-footer-pad-x, 16px);
            padding-right: var(--_sheet-footer-pad-x, 16px);
            height: calc(var(--_sheet-safe-bottom, 8px) + var(--_sheet-footer-row, 24px));
        }
        .curl-sheet-header-text {
            display: block;
            flex: 1 1 0%;
            min-width: 0;
            padding: 0 4px;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
        }
        .curl-sheet-footer-text {
            display: block;
            max-width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
        }
        ::-webkit-scrollbar { width: 12px; height: 12px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(128,128,128,0.3); border-radius: 9999px; border: 3px solid transparent; background-clip: padding-box; }
        ::-webkit-scrollbar-thumb:hover { background: rgba(128,128,128,0.5); border: 3px solid transparent; background-clip: padding-box; }
        #header {
            grid-column: 3 / 4;
            grid-row: 1;
        }
        #footer {
            grid-column: 3 / 4;
            grid-row: 3;
            align-self: end;
        }
        #header, #footer {
            display: grid;
            height: var(--_margin);
        }
        :is(#header, #footer) > * {
            display: flex;
            align-items: center;
            min-width: 0;
        }
        :is(#header, #footer) > * > * {
            width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
            font-size: .75em;
            opacity: .6;
        }
        </style>
        <div id="top">
            <div id="background" part="filter"></div>
            <div id="header"></div>
            <div id="curl-under-marginals" aria-hidden="true">
                <div id="curl-under-header-row" class="curl-sheet-header">
                    <span id="curl-under-left-icon" class="curl-sheet-header-icon"></span>
                    <span id="curl-under-header" class="curl-sheet-header-text"></span>
                    <span id="curl-under-right-icon" class="curl-sheet-header-icon"></span>
                </div>
                <div class="curl-sheet-footer"><span id="curl-under-footer" class="curl-sheet-footer-text"></span></div>
            </div>
            <div id="curl-under-shadow" aria-hidden="true">
                <div id="curl-under-shadow-bar"></div>
            </div>
            <div id="curl-sheet-top" aria-hidden="true">
                <div id="curl-top-marginals">
                    <div id="curl-top-header-row" class="curl-sheet-header">
                        <span id="curl-top-left-icon" class="curl-sheet-header-icon"></span>
                        <span id="curl-top-header" class="curl-sheet-header-text"></span>
                        <span id="curl-top-right-icon" class="curl-sheet-header-icon"></span>
                    </div>
                    <div class="curl-sheet-footer"><span id="curl-top-footer" class="curl-sheet-footer-text"></span></div>
                </div>
            </div>
            <div id="container-wrap">
                <div id="container"></div>
                <div id="seam-shadow" aria-hidden="true"></div>
                <div id="cover-dim" aria-hidden="true"></div>
                <div id="cover-layer" aria-hidden="true">
                    <div id="cover-clip">
                        <div id="cover-track"></div>
                    </div>
                    <div id="cover-shadow"></div>
                </div>
            </div>
            <div id="curl-inner-crease" aria-hidden="true">
                <div id="curl-inner-crease-bar"></div>
            </div>
            <div id="curl-flap-shadow-wrap" aria-hidden="true">
                <div id="curl-flap-shadow"></div>
            </div>
            <div id="curl-flap" aria-hidden="true">
                <div id="curl-flap-surface"></div>
                <div id="curl-flap-bleed">
                    <div id="curl-bleed-header-row" class="curl-sheet-header">
                        <span id="curl-bleed-left-icon" class="curl-sheet-header-icon"></span>
                        <span id="curl-bleed-header" class="curl-sheet-header-text"></span>
                        <span id="curl-bleed-right-icon" class="curl-sheet-header-icon"></span>
                    </div>
                    <div id="curl-bleed-content-box">
                        <div id="curl-bleed-track"></div>
                    </div>
                    <div class="curl-sheet-footer"><span id="curl-bleed-footer" class="curl-sheet-footer-text"></span></div>
                </div>
                <div id="curl-flap-lighting"></div>
            </div>
            <div id="footer"></div>
        </div>
        `

        this.#top = this.#root.getElementById('top')
        this.#background = this.#root.getElementById('background')
        this.#containerWrap = this.#root.getElementById('container-wrap')
        this.#container = this.#root.getElementById('container')
        this.#coverLayer = this.#root.getElementById('cover-layer')
        this.#coverClip = this.#root.getElementById('cover-clip')
        this.#coverTrack = this.#root.getElementById('cover-track')
        this.#coverShadow = this.#root.getElementById('cover-shadow')
        this.#seamShadow = this.#root.getElementById('seam-shadow')
        this.#coverDim = this.#root.getElementById('cover-dim')
        this.#curlUnderMarginals = this.#root.getElementById('curl-under-marginals')
        this.#curlUnderHeaderRow = this.#root.getElementById('curl-under-header-row')
        this.#curlUnderHeader = this.#root.getElementById('curl-under-header')
        this.#curlUnderLeftIcon = this.#root.getElementById('curl-under-left-icon')
        this.#curlUnderRightIcon = this.#root.getElementById('curl-under-right-icon')
        this.#curlUnderFooter = this.#root.getElementById('curl-under-footer')
        this.#curlUnderShadow = this.#root.getElementById('curl-under-shadow')
        this.#curlUnderShadowBar = this.#root.getElementById('curl-under-shadow-bar')
        this.#curlSheetTop = this.#root.getElementById('curl-sheet-top')
        this.#curlTopMarginals = this.#root.getElementById('curl-top-marginals')
        this.#curlTopHeaderRow = this.#root.getElementById('curl-top-header-row')
        this.#curlTopHeader = this.#root.getElementById('curl-top-header')
        this.#curlTopLeftIcon = this.#root.getElementById('curl-top-left-icon')
        this.#curlTopRightIcon = this.#root.getElementById('curl-top-right-icon')
        this.#curlTopFooter = this.#root.getElementById('curl-top-footer')
        this.#curlInnerCrease = this.#root.getElementById('curl-inner-crease')
        this.#curlInnerCreaseBar = this.#root.getElementById('curl-inner-crease-bar')
        this.#curlFlapShadowWrap = this.#root.getElementById('curl-flap-shadow-wrap')
        this.#curlFlapShadow = this.#root.getElementById('curl-flap-shadow')
        this.#curlFlap = this.#root.getElementById('curl-flap')
        this.#curlFlapSurface = this.#root.getElementById('curl-flap-surface')
        this.#curlFlapBleed = this.#root.getElementById('curl-flap-bleed')
        this.#curlBleedHeaderRow = this.#root.getElementById('curl-bleed-header-row')
        this.#curlBleedHeader = this.#root.getElementById('curl-bleed-header')
        this.#curlBleedLeftIcon = this.#root.getElementById('curl-bleed-left-icon')
        this.#curlBleedRightIcon = this.#root.getElementById('curl-bleed-right-icon')
        this.#curlBleedContentBox = this.#root.getElementById('curl-bleed-content-box')
        this.#curlBleedTrack = this.#root.getElementById('curl-bleed-track')
        this.#curlBleedFooter = this.#root.getElementById('curl-bleed-footer')
        this.#curlFlapLighting = this.#root.getElementById('curl-flap-lighting')
        this.#header = this.#root.getElementById('header')
        this.#footer = this.#root.getElementById('footer')
        this.#installCurlHeaderIcons()

        this.#observer.observe(this.#containerWrap)
        this.#container.addEventListener('scroll', () => {
            this.dispatchEvent(new Event('scroll'))
            if (this.#isScrollSnapActive()) {
                this.#onNativeScrollSnapScroll()
                return
            }
            if (!this.scrolled && !this.#programmaticScroll && !this.#locked && !this.#settleScrollAnim && !this.#touchScrolled) {
                this.#healMisalignedScroll()
            }
        })
        this.#container.addEventListener('scrollend', () => {
            if (this.#isScrollSnapActive()) this.#onNativeScrollSnapScrollEnd()
        })
        this.#container.addEventListener('scroll', debounce(() => {
            if (this.scrolled) {
                if (performance.now() - this.#justAnchored < 600)
                    this.#justAnchored = -Infinity
                else this.#afterScroll('scroll')
            }
        }, 250))

        const onWheel = e => this.#pullAtEdge(e.deltaY * (e.deltaMode === 1 ? 16 : 1), 'wheel')
        this.#container.addEventListener('wheel', onWheel, { passive: true })
        this.addEventListener('load', ({ detail: { doc } }) =>
            doc.addEventListener('wheel', onWheel, { passive: true }))
        const onTouchStart = this.#onTouchStart.bind(this)
        const onTouchEnd = this.#onTouchEnd.bind(this)
        const onTouchCancel = this.#onTouchCancel.bind(this)
        this.#onPointerCancelBound = this.#onPointerCancel.bind(this)
        this.#onPinchGestureBound = this.#onPinchGesture.bind(this)
        this.#boundTouchMove = this.#onTouchMove.bind(this)
        this.addEventListener('touchstart', onTouchStart, { passive: true })
        this.addEventListener('touchmove', this.#boundTouchMove, { passive: true })
        this.addEventListener('touchend', onTouchEnd)
        this.addEventListener('touchcancel', onTouchCancel)
        this.addEventListener('pointercancel', this.#onPointerCancelBound)
        this.addEventListener('gesturestart', this.#onPinchGestureBound, { passive: false })
        this.addEventListener('gesturechange', this.#onPinchGestureBound, { passive: false })
        this.#onWindowBlur = () => {
            if (!this.scrolled) this.snapToAlignedPage()
        }
        this.#onVisibilityChange = () => {
            if (document.hidden && !this.scrolled) this.snapToAlignedPage()
        }
        globalThis.addEventListener?.('blur', this.#onWindowBlur)
        document.addEventListener('visibilitychange', this.#onVisibilityChange)
        this.addEventListener('load', ({ detail: { doc } }) => {
            this.#touchMoveDocs.clear()
            this.#touchMoveDocs.add(doc)
            this.#syncTouchAction(doc)
            doc.addEventListener('touchstart', onTouchStart, { passive: true })
            doc.addEventListener('touchmove', this.#boundTouchMove, { passive: true })
            doc.addEventListener('touchend', onTouchEnd)
            doc.addEventListener('touchcancel', onTouchCancel)
            doc.addEventListener('pointercancel', this.#onPointerCancelBound)
            doc.addEventListener('gesturestart', this.#onPinchGestureBound, { passive: false })
            doc.addEventListener('gesturechange', this.#onPinchGestureBound, { passive: false })
        })

        this.addEventListener('relocate', ({ detail }) => {
            if (detail.reason === 'selection') setSelectionTo(this.#anchor, 0)
            else if (detail.reason === 'navigation') {
                if (this.#anchor === 1) setSelectionTo(detail.range, 1)
                else if (typeof this.#anchor === 'number')
                    setSelectionTo(detail.range, -1)
                else setSelectionTo(this.#anchor, -1)
            }
        })
        const checkPointerSelection = debounce((range, sel) => {
            if (!sel.rangeCount) return
            const selRange = sel.getRangeAt(0)
            const backward = selectionIsBackward(sel)
            if (backward && selRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
                this.prev()
            else if (!backward && selRange.compareBoundaryPoints(Range.END_TO_END, range) > 0)
                this.next()
        }, 700)
        this.addEventListener('load', ({ detail: { doc } }) => {
            let isPointerSelecting = false
            doc.addEventListener('pointerdown', () => isPointerSelecting = true)
            doc.addEventListener('pointerup', () => isPointerSelecting = false)
            let isKeyboardSelecting = false
            doc.addEventListener('keydown', () => isKeyboardSelecting = true)
            doc.addEventListener('keyup', () => isKeyboardSelecting = false)
            doc.addEventListener('selectionchange', () => {
                if (this.scrolled) return
                const sel = doc.getSelection()
                if (this.#isScrollSnapActive()) {
                    const hasRange = Boolean(sel && !sel.isCollapsed && sel.type === 'Range')
                    this.toggleAttribute('data-scroll-snap-selecting', hasRange)
                }
                const range = this.#lastVisibleRange
                if (!range) return
                if (!sel?.rangeCount) return
                if (isPointerSelecting && sel.type === 'Range')
                    checkPointerSelection(range, sel)
                else if (isKeyboardSelecting) {
                    const selRange = sel.getRangeAt(0).cloneRange()
                    const backward = selectionIsBackward(sel)
                    if (!backward) selRange.collapse()
                    this.#scrollToAnchor(selRange, 'follow')
                }
            })
            doc.addEventListener('focusin', e => this.scrolled ? null :
                // NOTE: `requestAnimationFrame` is needed in WebKit
                requestAnimationFrame(() => this.#scrollToAnchor(e.target, 'follow')))
        })

        this.#mediaQueryListener = () => {
            if (!this.#view) return
            const bg = getBackground(this.#view.document)
            this.#background.style.background = bg
            this.#coverClip.style.background = bg
            this.#refreshCurlPalette(bg)
        }
        this.#mediaQuery.addEventListener('change', this.#mediaQueryListener)
    }
    get #turnStyle() {
        const raw = this.getAttribute('turn-style')
        return raw && raw in PAGE_TURN_PROFILES ? raw : 'cover'
    }
    #isScrollSnapActive() {
        return shouldUseNativeScrollSnap({
            enabled: this.hasAttribute('scroll-snap'),
            scrolled: this.scrolled,
            vertical: this.#vertical,
            rtl: this.#rtl,
            animated: this.hasAttribute('animated'),
            turnStyle: this.#turnStyle,
            reducedMotion: Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches),
        })
    }
    #clearSnapSettleTimer() {
        if (this.#snapSettleTimer) {
            clearTimeout(this.#snapSettleTimer)
            this.#snapSettleTimer = 0
        }
    }
    #teardownSnapTrack() {
        this.#clearSnapSettleTimer()
        this.#snapTouchActive = false
        this.#snapScrollDirty = false
        this.#snapProgrammaticAnim = false
        this.#snapExpectedOffset = null
        this.#snapIgnoreUntil = -Infinity
        this.#snapHold = null
        this.#snapLanding = null
        this.removeAttribute('data-scroll-snap-holding')
        this.#snapTrackKey = ''
        if (this.#snapTrack) {
            this.#snapTrack.remove()
            this.#snapTrack = null
        }
    }
    #syncSnapTrack() {
        if (!this.#isScrollSnapActive() || !this.#view || !(this.size > 0)) {
            this.#teardownSnapTrack()
            return
        }
        const stride = Math.trunc(this.size)
        const pages = Math.max(0, this.pages)
        if (!(stride > 0) || pages <= 0) {
            this.#teardownSnapTrack()
            return
        }
        const hasPrev = this.#adjacentIndex(-1) != null
        const hasNext = this.#adjacentIndex(1) != null
        const key = `${stride}:${pages}:${hasPrev ? 1 : 0}:${hasNext ? 1 : 0}`
        if (key === this.#snapTrackKey && this.#snapTrack?.parentNode === this.#container) return
        let track = this.#snapTrack
        if (!track) {
            track = document.createElement('div')
            track.id = 'snap-track'
            track.setAttribute('aria-hidden', 'true')
            this.#snapTrack = track
        }
        if (track.parentNode !== this.#container) {
            this.#container.prepend(track)
        }
        track.style.width = `${pages * stride}px`
        const existing = track.children
        if (existing.length === pages) {
            for (let i = 0; i < pages; i++) {
                const slot = existing[i]
                slot.style.width = `${stride}px`
                const snappable = (i > 0 && i < pages - 1) || (i === 0 && hasPrev) || (i === pages - 1 && hasNext)
                slot.setAttribute('data-snap', snappable ? '1' : '0')
            }
        } else {
            const frag = document.createDocumentFragment()
            for (let i = 0; i < pages; i++) {
                const slot = document.createElement('div')
                slot.className = 'lantern-snap-slot'
                slot.style.width = `${stride}px`
                const snappable = (i > 0 && i < pages - 1) || (i === 0 && hasPrev) || (i === pages - 1 && hasNext)
                slot.setAttribute('data-snap', snappable ? '1' : '0')
                frag.append(slot)
            }
            track.replaceChildren(frag)
        }
        this.#snapTrackKey = key
    }
    #syncScrollSnapMode() {
        const active = this.#isScrollSnapActive()
        const changed = active !== this.#scrollSnapActive
        this.#scrollSnapActive = active
        this.toggleAttribute('data-scroll-snap-active', active)
        if (!active) {
            this.removeAttribute('data-scroll-snap-selecting')
            this.#teardownSnapTrack()
            if (!this.scrolled && this.#lockedStride > 0 && this.#container) {
                this.#container.style.overflowX = 'hidden'
            }
        } else {
            if (this.#container) this.#container.style.overflowX = ''
            this.#teardownCoverMirror()
            this.#syncSnapTrack()
        }
        if (changed) {
            this.#syncTouchAction()
            if (!active && this.#needsCoverMirror() && !this.scrolled) {
                this.#coverDirty = true
                this.#scheduleCoverSync()
            }
            if (this.#view?.element) {
                this.#view.element.style.willChange = !this.scrolled && !active && this.#coarsePointer() ? 'transform' : ''
            }
        }
    }
    // LANTERN: the system's own scroller outlives the chapter it was moving:
    // it can still be gliding (or have a position report on its way) when the
    // next chapter is already placed, and then it puts the old chapter's
    // offset into the new one. Landing on an edge page that way reads as
    // another chapter turn. So native scrolling is off while a chapter is
    // swapped, which ends the glide, and a move the reader did not make right
    // after it is undone (`#undoStrayScroll`).
    #holdNativeScroll() {
        if (!this.#isScrollSnapActive()) return () => {}
        const hold = this.#snapHold = { touched: this.#snapTouchActive }
        this.#snapLanding = null
        this.#clearSnapSettleTimer()
        this.toggleAttribute('data-scroll-snap-holding', true)
        return () => {
            if (this.#snapHold !== hold) return
            // A finger that came down meanwhile has ended the glide itself, and
            // what moves now is the reader's own swipe.
            if (!hold.touched) this.#snapLanding = {
                offset: this.#container[this.scrollProp],
                until: performance.now() + SNAP_LANDING_GUARD_MS,
            }
            // Two frames, so the scroller sees the stop and the new position.
            requestAnimationFrame(() => requestAnimationFrame(() => {
                if (this.#snapHold !== hold) return
                this.#snapHold = null
                this.removeAttribute('data-scroll-snap-holding')
            }))
        }
    }
    #undoStrayScroll() {
        const landing = this.#snapLanding
        if (!landing) return false
        if (performance.now() >= landing.until) {
            this.#snapLanding = null
            return false
        }
        if (Math.abs(this.#container[this.scrollProp] - landing.offset) <= 1) return false
        this.#clearSnapSettleTimer()
        this.#snapScrollDirty = false
        this.#writeScrollOffset(landing.offset)
        return true
    }
    #onNativeScrollSnapScroll() {
        if (this.#programmaticScroll || this.#snapProgrammaticAnim || !this.#view) return
        // Before the lock: an edge tap keeps it for 100ms after its chapter lands.
        if (this.#undoStrayScroll() || this.#locked) return
        const curScroll = this.#container.scrollLeft
        if (
            this.#snapExpectedOffset !== null
            && performance.now() < this.#snapIgnoreUntil
            && Math.abs(curScroll - this.#snapExpectedOffset) <= 1
        ) {
            return
        }
        this.#snapExpectedOffset = null
        this.#snapScrollDirty = true
        if (this.#snapTouchActive) return
        this.#clearSnapSettleTimer()
        const stride = this.size
        const nearBoundary = stride > 0 && Math.abs(curScroll - Math.round(curScroll / stride) * stride) <= 1
        const delay = nearBoundary ? 80 : 140
        this.#snapSettleTimer = setTimeout(() => {
            this.#snapSettleTimer = 0
            this.#onNativeScrollSnapSettled()
        }, delay)
    }
    #onNativeScrollSnapScrollEnd() {
        if (this.#snapProgrammaticAnim) return
        if (this.#undoStrayScroll() || this.#locked) return
        const curScroll = this.#container.scrollLeft
        if (
            this.#snapExpectedOffset !== null
            && performance.now() < this.#snapIgnoreUntil
            && Math.abs(curScroll - this.#snapExpectedOffset) <= 1
        ) {
            this.#snapExpectedOffset = null
            this.#snapScrollDirty = false
            this.#clearSnapSettleTimer()
            return
        }
        this.#clearSnapSettleTimer()
        if (!this.#snapTouchActive) this.#onNativeScrollSnapSettled()
    }
    #onNativeScrollSnapSettled() {
        this.#clearSnapSettleTimer()
        this.#snapScrollDirty = false
        if (!this.#isScrollSnapActive() || !this.#view || this.#locked || this.#snapProgrammaticAnim) return
        const stride = this.size
        const pages = this.pages
        if (!(stride > 0) || !(pages > 0)) return
        const res = resolveScrollSnapSettlement({
            scrollLeft: this.#container.scrollLeft,
            stride,
            pages,
            hasPrev: this.#adjacentIndex(-1) != null,
            hasNext: this.#adjacentIndex(1) != null,
        })
        if (res.action === 'prev-section' || res.action === 'next-section') {
            const dir = res.action === 'prev-section' ? -1 : 1
            const nextIndex = this.#adjacentIndex(dir)
            if (nextIndex == null) return
            void this.#turnQueue.run(async () => {
                this.#locked = true
                try {
                    await this.#goTo({
                        index: nextIndex,
                        anchor: dir < 0 ? () => 1 : () => 0,
                    })
                } finally {
                    this.#locked = false
                }
            })
            return
        }
        if (res.action === 'clamp' || !res.aligned) {
            this.#writeScrollOffset(res.offset)
        }
        this.#scrollBounds = [res.offset, this.atStart ? 0 : stride, this.atEnd ? 0 : stride]
        if (this.#lastRelocate?.page !== res.page || this.#lastRelocate?.index !== this.#index) {
            this.#scheduleAfterScroll('snap')
        }
    }
    #needsCoverMirror() {
        if (this.#isScrollSnapActive()) return false
        const style = this.#turnStyle
        return style === 'cover' || style === 'curl'
    }
    #refreshCurlPalette(backgroundCss) {
        let bg = backgroundCss
            || this.#coverClip?.style.background
            || this.#background?.style.background
            || ''
        let darkHint = Boolean(this.#mediaQuery?.matches)
        if (!parseCssRgb(bg) && typeof getComputedStyle === 'function') {
            const hostStyle = getComputedStyle(this)
            bg = hostStyle.getPropertyValue('--color-bg-surface').trim() || hostStyle.backgroundColor || bg
            const docEl = this.#view?.document?.documentElement
            const docScheme = docEl ? getComputedStyle(docEl).colorScheme : ''
            if (docScheme.includes('dark')) darkHint = true
            else if (docScheme.includes('light')) darkHint = false
        }
        this.#curlPalette = computeCurlPaperPalette(bg, darkHint)
        return this.#curlPalette
    }
    #setCurlActive(active) {
        const next = Boolean(active)
        if (this.#curlActive === next) return
        this.#curlActive = next
        this.toggleAttribute('data-curl-active', next)
        this.dispatchEvent(new CustomEvent('curl-state', { detail: { active: next } }))
    }
    #installCurlHeaderIcons() {
        // Exact 20x20 light-weight Phosphor ArrowLeft / BookOpen and Lantern AiMark
        // SVGs matching `src/components/icons.ts` so frame-0 curl handoff has zero icon blink.
        const arrowSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" fill="currentColor" viewBox="0 0 256 256"><path d="M222,128a6,6,0,0,1-6,6H54.49l61.75,61.76a6,6,0,1,1-8.48,8.48l-72-72a6,6,0,0,1,0-8.48l72-72a6,6,0,0,1,8.48,8.48L54.49,122H216A6,6,0,0,1,222,128Z"></path></svg>'
        const bookSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" fill="currentColor" viewBox="0 0 256 256"><path d="M232,50H160a38,38,0,0,0-32,17.55A38,38,0,0,0,96,50H24a6,6,0,0,0-6,6V200a6,6,0,0,0,6,6H96a26,26,0,0,1,26,26,6,6,0,0,0,12,0,26,26,0,0,1,26-26h72a6,6,0,0,0,6-6V56A6,6,0,0,0,232,50ZM96,194H30V62H96a26,26,0,0,1,26,26V204.31A37.86,37.86,0,0,0,96,194Zm130,0H160a37.87,37.87,0,0,0-26,10.32V88a26,26,0,0,1,26-26h66Z"></path></svg>'
        const aiSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.125" stroke-linecap="round" stroke-linejoin="round"><path fill="none" d="M12.3 2.6c.6 3.4 5.2 5.9 5.2 10.6a5.5 5.5 0 0 1-11 .1c0-2.4 1.2-4.1 2.6-5.2.3 1.6 1.1 2.5 2.1 2.8-.6-3-.2-5.9 1.1-8.3Z"></path><path d="M8.2 21.4c2.5.3 5.1.3 7.6 0"></path></svg>'
        const leftSvg = this.#sheetMarginals.leftIconKind === 'book' ? bookSvg : arrowSvg
        for (const el of [this.#curlUnderLeftIcon, this.#curlTopLeftIcon, this.#curlBleedLeftIcon]) {
            if (!el) continue
            if (el.getAttribute('data-kind') !== this.#sheetMarginals.leftIconKind) {
                el.setAttribute('data-kind', this.#sheetMarginals.leftIconKind)
                el.innerHTML = leftSvg
            }
        }
        for (const el of [this.#curlUnderRightIcon, this.#curlTopRightIcon, this.#curlBleedRightIcon]) {
            if (!el) continue
            if (!el.firstChild) el.innerHTML = aiSvg
        }
    }
    setSheetMarginals(config = {}) {
        const prev = this.#sheetMarginals
        this.#sheetMarginals = {
            header: typeof config.header === 'string' ? config.header : prev.header,
            footerCurrent: typeof config.footerCurrent === 'string' ? config.footerCurrent : prev.footerCurrent,
            footerNext: typeof config.footerNext === 'string' ? config.footerNext : prev.footerNext,
            footerPrev: typeof config.footerPrev === 'string' ? config.footerPrev : prev.footerPrev,
            narrow: typeof config.narrow === 'boolean' ? config.narrow : prev.narrow,
            showIcons: typeof config.showIcons === 'boolean' ? config.showIcons : prev.showIcons,
            leftIconKind: config.leftIconKind === 'book' || config.leftIconKind === 'arrow' ? config.leftIconKind : prev.leftIconKind,
            aiActive: typeof config.aiActive === 'boolean' ? config.aiActive : prev.aiActive,
            accentColor: typeof config.accentColor === 'string' ? config.accentColor : prev.accentColor,
            accentBgColor: typeof config.accentBgColor === 'string' ? config.accentBgColor : prev.accentBgColor,
            onAccentColor: typeof config.onAccentColor === 'string' ? config.onAccentColor : prev.onAccentColor,
            topSafe: typeof config.topSafe === 'string' ? config.topSafe : prev.topSafe,
            bottomSafe: typeof config.bottomSafe === 'string' ? config.bottomSafe : prev.bottomSafe,
            textColor: typeof config.textColor === 'string' ? config.textColor : prev.textColor,
            hidden: typeof config.hidden === 'boolean' ? config.hidden : prev.hidden,
        }
        this.#installCurlHeaderIcons()
        this.#applySheetMarginalStyles()
        // The host re-rendered for the page the curl landed on: its own
        // footer now reads right, so hand the corner back in this same task.
        if (this.#curlMarginalHold?.relocated) this.#releaseCurlMarginalHold()
    }
    #applySheetMarginalStyles() {
        if (!this.#top) return
        const m = this.#sheetMarginals
        this.#top.style.setProperty('--_sheet-safe-top', m.topSafe || '0px')
        this.#top.style.setProperty('--_sheet-safe-bottom', m.bottomSafe || '8px')
        this.#top.style.setProperty('--_sheet-header-row', m.narrow ? '40px' : '44px')
        this.#top.style.setProperty('--_sheet-footer-row', m.narrow ? '24px' : '32px')
        this.#top.style.setProperty('--_sheet-footer-pad-x', m.narrow ? '16px' : 'var(--spacing-page, 24px)')
        const showIcons = Boolean(m.narrow && m.showIcons && !m.hidden)
        const showHeaderRow = !m.hidden && (showIcons || Boolean(m.header))
        for (const row of [this.#curlUnderHeaderRow, this.#curlTopHeaderRow, this.#curlBleedHeaderRow]) {
            if (!row) continue
            row.style.display = showHeaderRow ? 'flex' : 'none'
            row.setAttribute('data-show-icons', showIcons ? '1' : '0')
            row.style.color = m.textColor || ''
        }
        for (const el of [this.#curlUnderLeftIcon, this.#curlTopLeftIcon, this.#curlBleedLeftIcon]) {
            if (!el) continue
            if (m.leftIconKind === 'book') {
                el.style.backgroundColor = m.accentBgColor || ''
                el.style.color = m.onAccentColor || ''
            } else {
                el.style.backgroundColor = ''
                el.style.color = ''
            }
        }
        for (const el of [this.#curlUnderRightIcon, this.#curlTopRightIcon, this.#curlBleedRightIcon]) {
            if (!el) continue
            el.style.color = m.aiActive && m.accentColor ? m.accentColor : ''
        }
        for (const el of [this.#curlUnderFooter, this.#curlTopFooter, this.#curlBleedFooter]) {
            if (!el?.parentElement) continue
            el.parentElement.style.color = m.textColor || ''
        }
    }
    #syncCurlSheetBoxes() {
        const metrics = this.#sheetMetrics
        if (!metrics) return
        if (this.#curlFlapBleed) {
            this.#curlFlapBleed.style.width = `${metrics.sheetW}px`
            this.#curlFlapBleed.style.height = `${metrics.sheetH}px`
        }
        if (this.#curlBleedContentBox) {
            this.#curlBleedContentBox.style.left = `${metrics.contentLeft}px`
            this.#curlBleedContentBox.style.top = `${metrics.contentTop}px`
            this.#curlBleedContentBox.style.width = `${metrics.contentW}px`
            this.#curlBleedContentBox.style.height = `${metrics.contentH}px`
        }
    }
    #updateSheetMetrics() {
        if (!this.#top || !this.#container) return null
        const topRect = this.#boxOf(this.#top)
        const containerRect = this.#boxOf(this.#container)
        const sheetW = topRect.width > 0
            ? Math.round(topRect.width)
            : (this.#lastLayout?.width || this.#container.clientWidth || 1)
        const sheetH = topRect.height > 0
            ? Math.round(topRect.height)
            : (this.#lastLayout?.height || this.#container.clientHeight || 1)
        const contentW = this.#lastLayout?.width || Math.round(containerRect.width) || sheetW
        const contentH = this.#lastLayout?.height || Math.round(containerRect.height) || sheetH
        const contentLeft = topRect.width > 0 ? Math.round(containerRect.left - topRect.left) : 0
        const contentTop = topRect.height > 0 ? Math.round(containerRect.top - topRect.top) : 0
        this.#sheetMetrics = { sheetW, sheetH, contentW, contentH, contentLeft, contentTop }
        this.#syncCurlSheetBoxes()
        return this.#sheetMetrics
    }
    #syncOverlayLayerBoxes(width, height) {
        const el = this.#coverLayer
        if (el) {
            if (width && height) {
                el.style.width = `${width}px`
                el.style.height = `${height}px`
                el.style.left = '0'
                el.style.right = '0'
                el.style.marginInline = 'auto'
            } else {
                el.style.width = ''
                el.style.height = ''
                el.style.left = ''
                el.style.right = ''
                el.style.marginInline = ''
            }
        }
        this.#updateSheetMetrics()
    }
    #syncTouchAction(doc) {
        const action = resolvePaginatorTouchAction({
            scrolled: this.scrolled,
            vertical: this.#vertical,
            coarsePointer: isCoarseTouchPointer(),
            scrollSnap: this.#isScrollSnapActive(),
        })
        const targets = doc ? [doc] : this.#touchMoveDocs
        for (const target of targets) {
            if (target?.documentElement?.style) {
                target.documentElement.style.touchAction = action
            }
        }
    }
    #disconnectCoverObserver() {
        if (this.#coverObserver) {
            this.#coverObserver.disconnect()
            this.#coverObserver = null
        }
        this.#coverObservedDoc = null
    }
    #observeLiveDocForCover() {
        const liveDoc = this.#view?.document
        const root = liveDoc?.documentElement
        if (!root || !this.#needsCoverMirror() || this.scrolled || this.#vertical || this.#rtl) {
            this.#disconnectCoverObserver()
            return
        }
        if (this.#coverObservedDoc === liveDoc && this.#coverObserver) return
        this.#disconnectCoverObserver()
        if (typeof MutationObserver !== 'function') return
        const observer = new MutationObserver(() => {
            this.#coverDirty = true
            this.#scheduleCoverSync()
        })
        observer.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
        })
        this.#coverObserver = observer
        this.#coverObservedDoc = liveDoc
    }
    #teardownCurlBleedMirror() {
        this.#curlBleedReady = false
        this.#curlBleedIframeSrc = null
        if (this.#curlBleedIframe) {
            this.#curlBleedIframe.remove()
            this.#curlBleedIframe = null
        }
        if (this.#curlBleedTrack) {
            this.#curlBleedTrack.replaceChildren()
            this.#curlBleedTrack.style.transform = ''
        }
    }
    #teardownCoverMirror() {
        this.#coverSyncToken += 1
        this.#disconnectCoverObserver()
        if (this.#coverSyncRaf) {
            cancelAnimationFrame(this.#coverSyncRaf)
            this.#coverSyncRaf = 0
        }
        this.#coverReady = false
        this.#coverDirty = true
        this.#coverFingerprint = ''
        this.#coverIframeSrc = null
        if (this.#coverOverlayer) {
            this.#coverOverlayer.remove()
            this.#coverOverlayer = null
        }
        this.#coverOverlayerToken = ''
        if (this.#coverIframe) {
            this.#coverIframe.remove()
            this.#coverIframe = null
        }
        if (this.#coverLayer) {
            this.#coverLayer.style.visibility = 'hidden'
            this.#coverLayer.style.transform = ''
            this.#coverLayer.style.clipPath = ''
            this.#coverLayer.style.webkitClipPath = ''
        }
        if (this.#coverShadow) this.#coverShadow.style.opacity = '0'
        this.#teardownCurlBleedMirror()
        this.#clearCurlLayers()
    }
    #releaseCurlMarginalHold() {
        const hold = this.#curlMarginalHold
        if (!hold) return
        this.#curlMarginalHold = null
        clearTimeout(hold.timer)
        if (this.#curlUnderMarginals) this.#curlUnderMarginals.style.visibility = 'hidden'
        this.#setCurlActive(false)
    }
    #clearCurlLayers() {
        this.#activeCurlYRatio = null
        const holdDir = this.#curlHoldDir
        const holdMarginals = holdDir !== 0 && this.#curlActive
            && this.#curlUnderMarginals?.style.visibility === 'visible'
        this.#curlHoldDir = 0
        if (this.#curlMarginalHold) {
            clearTimeout(this.#curlMarginalHold.timer)
            this.#curlMarginalHold = null
        }
        if (holdMarginals) {
            // On a backward curl the destination page was on #curl-sheet-top
            // (hidden below) while #curl-under-footer still carried the old
            // page's text — swap to the landed page's text before hiding the
            // top sheet so the hold never flashes back to the previous page.
            const m = this.#sheetMarginals
            const landedFooter = holdDir > 0
                ? (m.footerNext || m.footerCurrent)
                : (m.footerPrev || m.footerCurrent)
            if (this.#curlUnderFooter && this.#curlUnderFooter.textContent !== landedFooter) {
                this.#curlUnderFooter.textContent = landedFooter
            }
            // Fallback for a host that never answers with new marginals.
            const hold = { relocated: false, timer: 0 }
            hold.timer = setTimeout(() => {
                if (this.#curlMarginalHold === hold) this.#releaseCurlMarginalHold()
            }, 600)
            this.#curlMarginalHold = hold
        } else {
            this.#setCurlActive(false)
            if (this.#curlUnderMarginals) this.#curlUnderMarginals.style.visibility = 'hidden'
        }
        // Inherit (hidden) from #curl-sheet-top below; never left `visible`.
        if (this.#curlTopMarginals) this.#curlTopMarginals.style.visibility = ''
        if (this.#curlUnderShadow) this.#curlUnderShadow.style.visibility = 'hidden'
        if (this.#curlUnderShadowBar) {
            this.#curlUnderShadowBar.style.opacity = '0'
            this.#curlUnderShadowBar.style.transform = ''
        }
        if (this.#curlSheetTop) {
            this.#curlSheetTop.style.visibility = 'hidden'
            this.#curlSheetTop.style.clipPath = ''
            this.#curlSheetTop.style.webkitClipPath = ''
        }
        if (this.#curlInnerCrease) {
            this.#curlInnerCrease.style.visibility = 'hidden'
            this.#curlInnerCrease.style.clipPath = ''
            this.#curlInnerCrease.style.webkitClipPath = ''
        }
        if (this.#curlInnerCreaseBar) {
            this.#curlInnerCreaseBar.style.opacity = '0'
            this.#curlInnerCreaseBar.style.transform = ''
        }
        if (this.#curlFlapShadowWrap) this.#curlFlapShadowWrap.style.visibility = 'hidden'
        if (this.#curlFlapShadow) {
            this.#curlFlapShadow.style.opacity = '0'
            this.#curlFlapShadow.style.transform = ''
        }
        if (this.#curlFlap) {
            this.#curlFlap.style.visibility = 'hidden'
            this.#curlFlap.style.clipPath = ''
            this.#curlFlap.style.webkitClipPath = ''
        }
        if (this.#curlFlapSurface) {
            this.#curlFlapSurface.style.transform = ''
            this.#curlFlapSurface.style.background = ''
        }
        if (this.#curlFlapBleed) {
            this.#curlFlapBleed.style.transform = ''
            this.#curlFlapBleed.style.opacity = '0'
        }
        if (this.#curlFlapLighting) {
            this.#curlFlapLighting.style.transform = ''
            this.#curlFlapLighting.style.background = ''
        }
    }
    #liveExpandedSize() {
        const size = this.#lastLayout ? (this.#vertical ? this.#lastLayout.height : this.#lastLayout.width) : this.size
        const side = this.#vertical ? 'height' : 'width'
        const liveFrame = this.#view?.document?.defaultView?.frameElement
        const fromFrame = liveFrame ? Number.parseFloat(liveFrame.style?.[side]) : NaN
        if (Number.isFinite(fromFrame) && fromFrame >= size && size > 0) return fromFrame
        return Math.max(size || 0, (this.pages - 2) * (size || 0))
    }
    #computeLiveOverlayerToken(expandedSize) {
        const liveOverlayerEl = this.#view?.overlayer?.element
        if (!liveOverlayerEl || liveOverlayerEl.childNodes.length === 0) return ''
        const rawHtml = liveOverlayerEl.innerHTML ?? ''
        return `${liveOverlayerEl.childNodes.length}:${expandedSize}:${hashMirrorString(rawHtml)}`
    }
    #syncCoverOverlayer(size, expandedSize) {
        if (!this.#coverTrack) return
        const liveOverlayerEl = this.#view?.overlayer?.element
        const token = this.#computeLiveOverlayerToken(expandedSize)
        if (!token || !liveOverlayerEl) {
            if (this.#coverOverlayer) {
                this.#coverOverlayer.remove()
                this.#coverOverlayer = null
            }
            this.#coverOverlayerToken = ''
            return
        }
        if (this.#coverOverlayer && this.#coverOverlayerToken === token && this.#coverOverlayer.parentNode === this.#coverTrack) {
            return
        }
        const clone = liveOverlayerEl.cloneNode(true)
        clone.setAttribute('data-lantern-cover-overlayer', '1')
        clone.setAttribute('aria-hidden', 'true')
        clone.style.pointerEvents = 'none'
        clone.style.position = 'absolute'
        clone.style.top = this.#vertical ? `${size}px` : '0'
        clone.style.left = this.#vertical ? '0' : `${size}px`
        clone.style.margin = '0'
        clone.style[this.#vertical ? 'height' : 'width'] = `${expandedSize}px`
        clone.style[this.#vertical ? 'width' : 'height'] = '100%'
        if (this.#coverOverlayer) this.#coverOverlayer.replaceWith(clone)
        else this.#coverTrack.appendChild(clone)
        this.#coverOverlayer = clone
        this.#coverOverlayerToken = token
    }
    #applyBleedMirrorLayout() {
        const iframe = this.#curlBleedIframe
        const doc = iframe?.contentDocument
        const liveDoc = this.#view?.document
        const layout = this.#lastLayout
        if (this.#turnStyle !== 'curl' || !iframe || !doc?.body || !liveDoc?.body || !layout || layout.flow === 'scrolled') {
            this.#curlBleedReady = false
            return
        }
        syncCoverMirrorDocument(liveDoc, doc)
        const { width, height, gap, columnWidth } = layout
        const size = this.#vertical ? height : width
        const singleImage = !this.#vertical && liveDoc.documentElement.hasAttribute(SINGLE_IMAGE_ATTR)
        if (singleImage) doc.documentElement.setAttribute(SINGLE_IMAGE_ATTR, '')
        else doc.documentElement.removeAttribute(SINGLE_IMAGE_ATTR)
        const effectiveColumnWidth = computeColumnizeWidth({
            width,
            gap,
            columnWidth,
            singleImage,
            vertical: this.#vertical,
        })
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${effectiveColumnWidth}px`,
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            'width': `${width}px`,
            'height': `${height}px`,
            'padding': this.#vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            'overflow-wrap': 'break-word',
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            '-webkit-line-box-contain': 'block glyphs replaced',
            'background': 'transparent',
            'background-color': 'transparent',
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
            'background': 'transparent',
            'background-color': 'transparent',
        })
        const expandedSize = this.#liveExpandedSize()
        const side = this.#vertical ? 'height' : 'width'
        const otherSide = this.#vertical ? 'width' : 'height'
        iframe.style[side] = `${expandedSize}px`
        iframe.style[otherSide] = '100%'
        iframe.style.position = 'absolute'
        iframe.style.top = '0'
        iframe.style.left = `${size}px`
        iframe.style.border = '0'
        iframe.style.overflow = 'hidden'
        iframe.style.pointerEvents = 'none'
        iframe.style.background = 'transparent'
        doc.documentElement.style[side] = `${size}px`
        doc.documentElement.scrollLeft = 0
        doc.documentElement.scrollTop = 0
        if (this.#curlBleedTrack) {
            this.#curlBleedTrack.style[side] = `${expandedSize + size * 2}px`
            this.#curlBleedTrack.style[otherSide] = '100%'
        }
        this.#curlBleedReady = true
    }
    #ensureCurlBleedIframe() {
        if (this.#turnStyle !== 'curl' || this.scrolled || !this.#sectionSrc || this.#vertical || this.#rtl) {
            this.#teardownCurlBleedMirror()
            return
        }
        if (this.#curlBleedIframe && this.#curlBleedIframeSrc === this.#sectionSrc) {
            if (isTargetFrameDocument(this.#curlBleedIframe.contentDocument, this.#curlBleedIframe.src) && this.#curlBleedIframe.contentDocument?.body) {
                this.#applyBleedMirrorLayout()
            }
            return
        }
        this.#teardownCurlBleedMirror()
        const iframe = document.createElement('iframe')
        iframe.setAttribute('sandbox', 'allow-same-origin')
        iframe.setAttribute('scrolling', 'no')
        iframe.setAttribute('tabindex', '-1')
        iframe.setAttribute('aria-hidden', 'true')
        iframe.setAttribute('allowtransparency', 'true')
        this.#curlBleedIframe = iframe
        this.#curlBleedIframeSrc = this.#sectionSrc
        const onLoad = () => {
            if (this.#curlBleedIframe !== iframe || this.#curlBleedIframeSrc !== this.#sectionSrc) return
            if (!isTargetFrameDocument(iframe.contentDocument, iframe.src)) return
            iframe.removeEventListener('load', onLoad)
            this.#applyBleedMirrorLayout()
        }
        iframe.addEventListener('load', onLoad)
        this.#curlBleedTrack?.replaceChildren(iframe)
        iframe.src = this.#sectionSrc
    }
    #applyCoverMirrorLayout() {
        const iframe = this.#coverIframe
        const doc = iframe?.contentDocument
        const liveDoc = this.#view?.document
        const layout = this.#lastLayout
        if (!iframe || !doc?.body || !liveDoc?.body || !layout || layout.flow === 'scrolled') {
            this.#coverReady = false
            return
        }
        // Mirror full live chapter state (head/root/adopted/CSSOM stylesheets,
        // html/body attributes & CSS variables, and all annotated body DOM such
        // as sentence glosses, ruby preglosses, weave, word marks, typography
        // classes, and dark-media flags) with zero listeners or live Ranges.
        syncCoverMirrorDocument(liveDoc, doc)
        const { width, height, gap, columnWidth } = layout
        const size = this.#vertical ? height : width
        const singleImage = !this.#vertical && liveDoc.documentElement.hasAttribute(SINGLE_IMAGE_ATTR)
        if (singleImage) doc.documentElement.setAttribute(SINGLE_IMAGE_ATTR, '')
        else doc.documentElement.removeAttribute(SINGLE_IMAGE_ATTR)
        const effectiveColumnWidth = computeColumnizeWidth({
            width,
            gap,
            columnWidth,
            singleImage,
            vertical: this.#vertical,
        })
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${effectiveColumnWidth}px`,
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            'width': `${width}px`,
            'height': `${height}px`,
            'padding': this.#vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            'overflow-wrap': 'break-word',
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
        })
        const expandedSize = this.#liveExpandedSize()
        const side = this.#vertical ? 'height' : 'width'
        const otherSide = this.#vertical ? 'width' : 'height'
        iframe.style[side] = `${expandedSize}px`
        iframe.style[otherSide] = '100%'
        iframe.style.position = 'absolute'
        iframe.style.top = '0'
        iframe.style.left = `${size}px`
        iframe.style.border = '0'
        iframe.style.overflow = 'hidden'
        iframe.style.pointerEvents = 'none'
        doc.documentElement.style[side] = `${size}px`
        doc.documentElement.scrollLeft = 0
        doc.documentElement.scrollTop = 0
        this.#coverTrack.style[side] = `${expandedSize + size * 2}px`
        this.#coverTrack.style[otherSide] = '100%'
        const bg = getBackground(liveDoc)
        if (bg) {
            this.#coverClip.style.background = bg
            this.#refreshCurlPalette(bg)
        }
        this.#syncCoverOverlayer(size, expandedSize)
        if (this.#turnStyle === 'curl') {
            if (this.#curlBleedIframe && this.#curlBleedIframeSrc === this.#sectionSrc && isTargetFrameDocument(this.#curlBleedIframe.contentDocument, this.#curlBleedIframe.src)) {
                this.#applyBleedMirrorLayout()
            }
        } else {
            this.#teardownCurlBleedMirror()
        }
        this.#coverDirty = false
        this.#coverFingerprint = computeMirrorStyleFingerprint(liveDoc, this.pages, expandedSize)
        this.#coverReady = true
    }
    #syncCoverMirrorNow() {
        if (this.scrolled || !this.#needsCoverMirror() || this.#vertical || this.#rtl) return
        if (!this.#coverIframe || this.#coverIframeSrc !== this.#sectionSrc) return
        const liveDoc = this.#view?.document
        const mirrorDoc = this.#coverIframe.contentDocument
        if (!liveDoc?.body || !mirrorDoc?.body || !this.#lastLayout) return
        if (!isTargetFrameDocument(mirrorDoc, this.#coverIframe.src)) return
        const expandedSize = this.#liveExpandedSize()
        const fp = computeMirrorStyleFingerprint(liveDoc, this.pages, expandedSize)
        const overlayerToken = this.#computeLiveOverlayerToken(expandedSize)
        if (!this.#coverReady || this.#coverDirty || fp !== this.#coverFingerprint || overlayerToken !== this.#coverOverlayerToken) {
            if (this.#coverSyncRaf) {
                cancelAnimationFrame(this.#coverSyncRaf)
                this.#coverSyncRaf = 0
            }
            this.#applyCoverMirrorLayout()
        }
    }
    syncCoverMirror() {
        this.#coverDirty = true
        if (this.#coverIframe && this.#coverIframeSrc === this.#sectionSrc && isTargetFrameDocument(this.#coverIframe.contentDocument, this.#coverIframe.src)) {
            this.#syncCoverMirrorNow()
        } else {
            this.#scheduleCoverSync()
        }
    }
    #scheduleCoverSync() {
        if (this.scrolled || !this.#needsCoverMirror() || !this.#sectionSrc || !this.#lastLayout || this.#vertical || this.#rtl) {
            this.#teardownCoverMirror()
            return
        }
        this.#observeLiveDocForCover()
        // Never mutate the mirror mid-drag or mid-turn animation; defer until settle.
        if (this.#touchScrolled || this.#dragOffset !== 0 || this.#settleScrollAnim) {
            this.#coverDirty = true
            return
        }
        const token = ++this.#coverSyncToken
        if (this.#coverSyncRaf) cancelAnimationFrame(this.#coverSyncRaf)
        this.#coverSyncRaf = requestAnimationFrame(() => {
            this.#coverSyncRaf = 0
            if (token !== this.#coverSyncToken) return
            if (this.scrolled || !this.#needsCoverMirror() || !this.#sectionSrc || !this.#view?.document?.body) {
                this.#teardownCoverMirror()
                return
            }
            if (this.#touchScrolled || this.#dragOffset !== 0 || this.#settleScrollAnim) {
                this.#coverDirty = true
                return
            }
            if (this.#coverIframe && this.#coverIframeSrc === this.#sectionSrc) {
                if (isTargetFrameDocument(this.#coverIframe.contentDocument, this.#coverIframe.src) && this.#coverIframe.contentDocument?.body) {
                    this.#applyCoverMirrorLayout()
                }
                this.#ensureCurlBleedIframe()
                return
            }
            this.#coverReady = false
            this.#coverDirty = true
            this.#coverFingerprint = ''
            if (this.#coverOverlayer) {
                this.#coverOverlayer.remove()
                this.#coverOverlayer = null
            }
            this.#coverOverlayerToken = ''
            if (this.#coverIframe) this.#coverIframe.remove()
            const iframe = document.createElement('iframe')
            iframe.setAttribute('sandbox', 'allow-same-origin')
            iframe.setAttribute('scrolling', 'no')
            iframe.setAttribute('tabindex', '-1')
            iframe.setAttribute('aria-hidden', 'true')
            this.#coverIframe = iframe
            this.#coverIframeSrc = this.#sectionSrc
            const onLoad = () => {
                if (this.#coverIframe !== iframe || this.#coverIframeSrc !== this.#sectionSrc) return
                if (!isTargetFrameDocument(iframe.contentDocument, iframe.src)) return
                iframe.removeEventListener('load', onLoad)
                this.#applyCoverMirrorLayout()
            }
            iframe.addEventListener('load', onLoad)
            this.#coverTrack.replaceChildren(iframe)
            iframe.src = this.#sectionSrc
            this.#ensureCurlBleedIframe()
        })
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'flow':
                this.#syncTouchAction()
                this.#syncScrollSnapMode()
                this.render()
                break
            case 'turn-style':
                this.#settleScrollAnim?.()
                this.#clearDragTransform()
                this.#syncScrollSnapMode()
                if (this.#turnStyle !== 'curl') this.#teardownCurlBleedMirror()
                if (this.#needsCoverMirror()) {
                    this.#coverDirty = true
                    this.#scheduleCoverSync()
                }
                else this.#teardownCoverMirror()
                break
            case 'scroll-snap':
                this.#settleScrollAnim?.()
                this.#clearDragTransform()
                this.#syncScrollSnapMode()
                break
            case 'animated':
                if (this.hasAttribute('scroll-snap') || this.#scrollSnapActive) {
                    this.#settleScrollAnim?.()
                    this.#clearDragTransform()
                    this.#syncScrollSnapMode()
                }
                break
            case 'gap':
            case 'margin':
            case 'max-block-size':
            case 'max-column-count':
                this.#top.style.setProperty('--_' + name, value)
                break
            case 'max-inline-size':
                // needs explicit `render()` as it doesn't necessarily resize
                this.#top.style.setProperty('--_' + name, value)
                this.render()
                break
            case 'resize-dragging':
                // When drag ends (attribute removed), do one final render
                if (value == null) this.render()
                break
        }
    }
    open(book) {
        this.bookDir = book.dir
        this.sections = book.sections
        book.transformTarget?.addEventListener('data', ({ detail }) => {
            if (detail.type !== 'text/css') return
            const w = innerWidth
            const h = innerHeight
            detail.data = Promise.resolve(detail.data).then(data => data
                // unprefix as most of the props are (only) supported unprefixed.
                // The delimiter is captured and put back rather than matched
                // with `(?<=…)`: WebKit has no lookbehind before Safari 16.4,
                // and on macOS 12 this pattern throws when it is built, which
                // is every stylesheet of every book.
                .replace(/([{\s;])-epub-/gi, '$1')
                // replace vw and vh as they cause problems with layout
                .replace(/(\d*\.?\d+)vw/gi, (_, d) => parseFloat(d) * w / 100 + 'px')
                .replace(/(\d*\.?\d+)vh/gi, (_, d) => parseFloat(d) * h / 100 + 'px')
                // `page-break-*` unsupported in columns; replace with `column-break-*`
                .replace(/page-break-(after|before|inside)\s*:/gi, (_, x) =>
                    `-webkit-column-break-${x}:`)
                .replace(/break-(after|before|inside)\s*:\s*(avoid-)?page/gi, (_, x, y) =>
                    `break-${x}: ${y ?? ''}column`))
        })
    }
    #createView() {
        if (this.#view) {
            this.#view.destroy()
            // A pinned outgoing view stays on screen until the new one is laid out.
            if (this.#view.element !== this.#heldView) this.#container.removeChild(this.#view.element)
        }
        this.#view = new View({
            container: this,
            onExpand: () => {
                this.#syncSnapTrack()
                this.#scrollToAnchor(this.#anchor)
                if (this.#needsCoverMirror() && !this.scrolled) {
                    this.#coverDirty = true
                    this.#scheduleCoverSync()
                }
            },
        })
        return this.#view
    }
    #beforeRender({ vertical, rtl, background }) {
        this.#vertical = vertical
        this.#rtl = rtl
        this.#top.classList.toggle('vertical', vertical)
        this.#syncTouchAction()

        // set background to `doc` background
        // this is needed because the iframe does not fill the whole element
        if (background) {
            this.#background.style.background = background
            this.#coverClip.style.background = background
            this.#refreshCurlPalette(background)
        }

        const { width: rawWidth, height: rawHeight } = this.#boxOf(this.#containerWrap)
        clearTimeout(this.#resizeTimeout)
        this.#resizeTimeout = 0
        this.#lastRenderedWrapSize = { width: rawWidth, height: rawHeight }
        const rawSize = vertical ? rawHeight : rawWidth

        const style = getComputedStyle(this.#top)
        const maxInlineSize = parseFloat(style.getPropertyValue('--_max-inline-size'))
        const maxColumnCount = parseInt(style.getPropertyValue('--_max-column-count-spread'))
        const margin = parseFloat(style.getPropertyValue('--_margin'))
        this.#margin = margin

        const g = parseFloat(style.getPropertyValue('--_gap')) / 100
        const flow = this.getAttribute('flow')
        if (flow === 'scrolled') {
            this.#lockedStride = 0
            this.#syncScrollSnapMode()
            this.#container.style.width = ''
            this.#container.style.height = ''
            this.#container.style.marginInline = ''
            this.#container.style.overflowX = ''
            this.#container.style.overflowY = ''
            this.#syncOverlayLayerBoxes(0, 0)
            // FIXME: vertical-rl only, not -lr
            this.setAttribute('dir', vertical ? 'rtl' : 'ltr')
            this.#top.style.padding = '0'
            const gap = -g / (g - 1) * rawSize
            const columnWidth = maxInlineSize

            this.heads = null
            this.feet = null
            this.#header.replaceChildren()
            this.#footer.replaceChildren()

            return { flow, margin, gap, columnWidth, width: rawWidth, height: rawHeight }
        }

        const coarsePointer = Boolean(globalThis.matchMedia?.('(pointer: coarse)')?.matches)
        const viewportWidth = Number.isFinite(globalThis.innerWidth) && globalThis.innerWidth > 0
            ? globalThis.innerWidth
            : rawWidth
        const viewportHeight = Number.isFinite(globalThis.innerHeight) && globalThis.innerHeight > 0
            ? globalThis.innerHeight
            : rawHeight
        const quantized = computeIntegerPaginatedLayout({
            rawWidth,
            rawHeight,
            gapFraction: g,
            maxInlineSize,
            maxColumnCount,
            vertical,
            coarsePointer,
            viewportWidth,
            viewportHeight,
        })
        const { width, height, stride, gap, columnWidth, divisor } = quantized
        if (rawWidth >= 1 && rawHeight >= 1) {
            this.#lockedStride = stride
            this.#container.style.width = `${width}px`
            this.#container.style.height = `${height}px`
            this.#container.style.marginInline = 'auto'
            this.#container.style.overflowX = this.#isScrollSnapActive() ? '' : 'hidden'
            this.#container.style.overflowY = 'hidden'
            this.#syncOverlayLayerBoxes(width, height)
            this.#syncScrollSnapMode()
        } else {
            this.#lockedStride = 0
        }
        this.setAttribute('dir', rtl ? 'rtl' : 'ltr')

        const marginalDivisor = vertical
            ? Math.min(2, Math.ceil(width / maxInlineSize))
            : divisor
        const marginalStyle = {
            gridTemplateColumns: `repeat(${marginalDivisor}, 1fr)`,
            gap: `${gap}px`,
            direction: this.bookDir === 'rtl' ? 'rtl' : 'ltr',
        }
        Object.assign(this.#header.style, marginalStyle)
        Object.assign(this.#footer.style, marginalStyle)
        const heads = makeMarginals(marginalDivisor, 'head')
        const feet = makeMarginals(marginalDivisor, 'foot')
        this.heads = heads.map(el => el.children[0])
        this.feet = feet.map(el => el.children[0])
        this.#header.replaceChildren(...heads)
        this.#footer.replaceChildren(...feet)

        const layout = { height, width, margin, gap, columnWidth }
        this.#lastLayout = layout
        return layout
    }
    render() {
        if (!this.#view) return
        this.#settleScrollAnim?.()
        this.#clearDragTransform()
        this.#flushPendingAfterScroll()
        const layout = this.#beforeRender({
            vertical: this.#vertical,
            rtl: this.#rtl,
        })
        this.#lastLayout = layout
        this.#view.render(layout)
        this.#scrollToAnchor(this.#anchor)
        this.#coverDirty = true
        this.#scheduleCoverSync()
    }
    get scrolled() {
        return this.getAttribute('flow') === 'scrolled'
    }
    get scrollProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'scrollLeft' : 'scrollTop')
            : scrolled ? 'scrollTop' : 'scrollLeft'
    }
    get sideProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'width' : 'height')
            : scrolled ? 'height' : 'width'
    }
    // LANTERN: see `unscaledBox`.
    #boxOf(element) {
        const scale = this.getBoundingClientRect().width / parseFloat(getComputedStyle(this).width)
        return unscaledBox(element.getBoundingClientRect(), scale)
    }
    get size() {
        if (!this.scrolled && this.#lockedStride > 0) return this.#lockedStride
        return this.#boxOf(this.#container)[this.sideProp]
    }
    // LANTERN: viewport rect of the page area. The #top grid flanks the
    // container with `1fr` tracks that absorb whatever width the column cap
    // leaves over, so on a wide window those tracks are blank strips several
    // hundred pixels across. Lantern parks the lookup card in one of them
    // instead of over the text, and needs to know where the text ends to do it.
    // A superset of the text — the container also holds the half-gap margin
    // tracks — which is the safe direction to be wrong in. The shadow root is
    // closed, so this cannot be measured from outside without a getter.
    get pageRect() {
        return this.#container?.getBoundingClientRect() ?? null
    }
    // LANTERN: Capture the current paginated layout state synchronously before
    // a side-panel spread reflow (2-page <-> 1-page) so the host can crossfade
    // an inert 1:1 mirror of the outgoing layout while the live view reflows
    // once underneath. Creates zero live Ranges and mutates nothing in the
    // chapter document.
    captureReflowSnapshot() {
        if (this.scrolled || !this.#view?.document?.body || !this.#lastLayout) return null
        const liveDoc = this.#view.document
        const layout = { ...this.#lastLayout }
        const singleImage = !this.#vertical && liveDoc.documentElement.hasAttribute(SINGLE_IMAGE_ATTR)
        const effectiveColumnWidth = computeColumnizeWidth({
            width: layout.width,
            gap: layout.gap,
            columnWidth: layout.columnWidth,
            singleImage,
            vertical: this.#vertical,
        })
        const { cssText, fallbackLinks } = collectLiveDocumentCss(liveDoc)
        return {
            liveDoc,
            overlayerEl: this.#view.overlayer?.element ?? null,
            layout,
            effectiveColumnWidth,
            expandedSize: this.#liveExpandedSize(),
            scrollOffset: this.#container ? this.#container[this.scrollProp] : 0,
            vertical: this.#vertical,
            rtl: this.#rtl,
            singleImage,
            background: this.#coverClip?.style.background || this.#background?.style.background || getBackground(liveDoc) || '',
            containerRect: this.#container?.getBoundingClientRect?.() ?? null,
            cssText,
            fallbackLinks,
        }
    }
    get viewSize() {
        return this.#boxOf(this.#view.element)[this.sideProp]
    }
    get start() {
        return Math.abs(this.#container[this.scrollProp])
    }
    get end() {
        return this.start + this.size
    }
    get page() {
        return Math.floor(((this.start + this.end) / 2) / this.size)
    }
    get pages() {
        return Math.round(this.viewSize / this.size)
    }
    #flushPendingAfterScroll() {
        if (this.#pendingAfterScrollRaf) {
            cancelAnimationFrame(this.#pendingAfterScrollRaf)
            this.#pendingAfterScrollRaf = 0
        }
        const reason = this.#pendingAfterScrollReason
        this.#pendingAfterScrollReason = null
        if (reason != null) this.#afterScroll(reason)
    }
    #scheduleAfterScroll(reason) {
        if (this.#pendingAfterScrollRaf) cancelAnimationFrame(this.#pendingAfterScrollRaf)
        this.#pendingAfterScrollReason = reason
        this.#pendingAfterScrollRaf = requestAnimationFrame(() => {
            this.#pendingAfterScrollRaf = 0
            const r = this.#pendingAfterScrollReason
            this.#pendingAfterScrollReason = null
            if (r != null) this.#afterScroll(r)
        })
    }
    #writeScrollOffset(offset) {
        const element = this.#container
        if (!element) return
        const target = !this.scrolled && Number.isFinite(offset) ? Math.round(offset) : offset
        this.#programmaticScroll = true
        if (this.#isScrollSnapActive()) {
            this.#snapExpectedOffset = target
            this.#snapIgnoreUntil = performance.now() + 250
            // A relayout that moves the page moves the landing with it.
            if (this.#snapLanding) this.#snapLanding.offset = target
        }
        element[this.scrollProp] = target
        this.#programmaticScroll = false
    }
    #healMisalignedScroll() {
        if (this.scrolled || !this.#view || !(this.#lockedStride > 0)) return
        const element = this.#container
        const stride = this.#lockedStride
        const cur = element[this.scrollProp]
        const { offset, aligned } = resolveAlignedPageOffset({
            scrollOffset: cur,
            stride,
            pages: this.pages,
            rtl: this.#rtl,
        })
        if (aligned) return
        this.#writeScrollOffset(offset)
        this.#scrollBounds = [offset, this.atStart ? 0 : stride, this.atEnd ? 0 : stride]
    }
    // LANTERN: Authoritative hard page-snap guard (Issue #475 killer).
    // Immediately cancels any in-flight drag or turn animation and locks the
    // container onto the exact nearest valid integer page boundary.
    snapToAlignedPage({ emitRelocate = false } = {}) {
        if (this.scrolled || !this.#view) return false
        this.#clearSnapSettleTimer()
        this.#snapTouchActive = false
        this.#snapScrollDirty = false
        const activeSel = this.#view.document?.getSelection?.()
        const hasActiveSelection = Boolean(activeSel && !activeSel.isCollapsed && activeSel.type === 'Range')
        if (!hasActiveSelection) this.removeAttribute('data-scroll-snap-selecting')
        const hadActiveAnim = Boolean(this.#settleScrollAnim)
        const hadDrag = this.#touchScrolled || this.#dragOffset !== 0 || this.#pendingDragOffset !== null
        this.#touchScrolled = false
        this.#touchState = null
        if (hadActiveAnim) this.#settleScrollAnim?.()
        this.#clearDragTransform()
        const stride = this.size
        if (!(stride > 0)) return hadActiveAnim || hadDrag
        const cur = this.#container[this.scrollProp]
        const { offset, aligned } = resolveAlignedPageOffset({
            scrollOffset: cur,
            stride,
            pages: this.pages,
            rtl: this.#rtl,
        })
        if (!aligned || hadDrag || hadActiveAnim) {
            this.#writeScrollOffset(offset)
            this.#scrollBounds = [offset, this.atStart ? 0 : stride, this.atEnd ? 0 : stride]
            if (emitRelocate && !aligned) this.#afterScroll('snap')
            return true
        }
        return false
    }
    #cancelPendingDragFrame() {
        if (this.#pendingDragRaf) {
            cancelAnimationFrame(this.#pendingDragRaf)
            this.#pendingDragRaf = 0
        }
        this.#pendingDragOffset = null
    }
    #flushPendingDragFrame() {
        if (this.#pendingDragRaf) {
            cancelAnimationFrame(this.#pendingDragRaf)
            this.#pendingDragRaf = 0
        }
        if (this.#pendingDragOffset !== null) {
            const nextOffset = this.#pendingDragOffset
            this.#pendingDragOffset = null
            this.#renderDragOffset(nextOffset)
        }
    }
    #clearDragTransform() {
        this.#cancelPendingDragFrame()
        this.#dragOffset = 0
        const moved = this.#view?.element
        if (moved) {
            moved.style.transform = ''
            moved.style.filter = ''
            moved.style.clipPath = ''
            // LANTERN: on a touch screen the page strip stays on its own
            // compositing layer between turns. Promoting it at the first frame
            // of each drag (and dropping it after) made WebKit build the layer's
            // tiles exactly when the finger started moving; Readest fixed the
            // same intermittent first-frame stutter on iPhone this way
            // (readest#4768).
            moved.style.willChange = !this.scrolled && !this.#isScrollSnapActive() && this.#coarsePointer() ? 'transform' : ''
        }
        if (this.#container) {
            this.#container.style.filter = ''
            this.#container.style.background = ''
            this.#container.style.willChange = ''
        }
        if (this.#coverLayer) {
            this.#coverLayer.style.visibility = 'hidden'
            this.#coverLayer.style.transform = ''
            this.#coverLayer.style.clipPath = ''
            this.#coverLayer.style.webkitClipPath = ''
        }
        if (this.#coverShadow) this.#coverShadow.style.opacity = '0'
        if (this.#coverDim) this.#coverDim.style.opacity = '0'
        if (this.#seamShadow) {
            this.#seamShadow.style.opacity = '0'
            this.#seamShadow.style.transform = ''
        }
        this.#clearCurlLayers()
        if (this.#coverDirty && this.#needsCoverMirror() && !this.scrolled && !this.#touchScrolled && !this.#settleScrollAnim) {
            this.#scheduleCoverSync()
        }
    }
    #coarsePointerQuery = null
    #coarsePointer() {
        this.#coarsePointerQuery ??= globalThis.matchMedia?.('(pointer: coarse)') ?? false
        return Boolean(this.#coarsePointerQuery?.matches)
    }
    #canUseCoverLayer() {
        return (
            this.#turnStyle === 'cover'
            && this.#coverReady
            && !this.#vertical
            && !this.#rtl
            && this.scrollProp === 'scrollLeft'
        )
    }
    #canUseCurlLayer() {
        return (
            this.#turnStyle === 'curl'
            && this.#coverReady
            && !this.#vertical
            && !this.#rtl
            && this.scrollProp === 'scrollLeft'
        )
    }
    #renderCurlFrame({ curScroll, size, dir, p, yRatio }) {
        const moved = this.#view?.element
        if (!moved) return
        const metrics = this.#sheetMetrics ?? this.#updateSheetMetrics()
        const sheetW = metrics?.sheetW || size
        const sheetH = metrics?.sheetH || this.#lastLayout?.height || this.#container.clientHeight || 1
        const contentLeft = metrics?.contentLeft ?? 0
        const contentTop = metrics?.contentTop ?? 0
        const contentW = metrics?.contentW || size
        const contentH = metrics?.contentH || sheetH
        const direction = dir > 0 ? 'forward' : 'backward'
        const progress = Math.max(0, Math.min(1, Number.isFinite(p) ? p : 0))
        const geom = computeCurlGeometry({ width: sheetW, height: sheetH, progress, yRatio, direction })
        const pal = this.#curlPalette ?? this.#refreshCurlPalette()
        const topPageOffset = dir > 0 ? curScroll : curScroll - size
        const viewWidth = Number.parseFloat(moved.style.width) || this.#container.scrollWidth

        if (this.#curlMarginalHold) {
            clearTimeout(this.#curlMarginalHold.timer)
            this.#curlMarginalHold = null
        }
        this.#setCurlActive(true)

        // Sync printed running header & footer on both full-screen sheets and bleed-through.
        const m = this.#sheetMarginals
        const topFooterText = dir > 0 ? m.footerCurrent : (m.footerPrev || m.footerCurrent)
        const underFooterText = dir > 0 ? (m.footerNext || m.footerCurrent) : m.footerCurrent
        const showMarginals = !m.hidden && Boolean(m.header || (m.narrow && m.showIcons) || topFooterText || underFooterText)
        if (showMarginals) {
            if (this.#curlUnderHeader && this.#curlUnderHeader.textContent !== m.header) {
                this.#curlUnderHeader.textContent = m.header
            }
            if (this.#curlUnderFooter && this.#curlUnderFooter.textContent !== underFooterText) {
                this.#curlUnderFooter.textContent = underFooterText
            }
            if (this.#curlTopHeader && this.#curlTopHeader.textContent !== m.header) {
                this.#curlTopHeader.textContent = m.header
            }
            if (this.#curlTopFooter && this.#curlTopFooter.textContent !== topFooterText) {
                this.#curlTopFooter.textContent = topFooterText
            }
            if (this.#curlBleedHeader && this.#curlBleedHeader.textContent !== m.header) {
                this.#curlBleedHeader.textContent = m.header
            }
            if (this.#curlBleedFooter && this.#curlBleedFooter.textContent !== topFooterText) {
                this.#curlBleedFooter.textContent = topFooterText
            }
            if (this.#curlUnderMarginals) this.#curlUnderMarginals.style.visibility = 'visible'
            // LANTERN: the top sheet's running head/foot is a child of
            // #curl-sheet-top and must only ever inherit its visibility. An
            // explicit `visible` here beats the parent's `hidden` (CSS lets a
            // visible child of a hidden box paint), so once #clearCurlLayers
            // hid the sheet these kept painting the last curl's numbers over
            // the outer footer: 7% / 17 页 over 8% / 10 页 (2026-12-13).
            if (this.#curlTopMarginals) this.#curlTopMarginals.style.visibility = ''
        } else {
            if (this.#curlUnderMarginals) this.#curlUnderMarginals.style.visibility = 'hidden'
            if (this.#curlTopMarginals) this.#curlTopMarginals.style.visibility = 'hidden'
            if (this.#curlBleedHeader) this.#curlBleedHeader.textContent = ''
            if (this.#curlBleedFooter) this.#curlBleedFooter.textContent = ''
        }

        // Layer 1: stationary revealed under-page (isolated so page N+2 never bleeds).
        moved.style.willChange = 'transform'
        moved.style.filter = ''
        moved.style.clipPath = computeCoverUnderlayClip({ curScroll, size, viewSize: viewWidth, dir })
        moved.style.transform = dir > 0 ? `translate3d(${-size}px, 0, 0)` : 'translate3d(0px, 0, 0)'
        this.#container.style.background = this.#coverClip.style.background || this.#background.style.background
        this.#container.style.filter = ''

        // Layer 1b: full-height dynamic fold/flap cast shadow falling onto the revealed under-page.
        if (geom.underShadowOpacity > 0.001) {
            const [ox, oy] = geom.underShadowOrigin
            this.#curlUnderShadow.style.visibility = 'visible'
            this.#curlUnderShadowBar.style.width = `${geom.underShadowWidth}px`
            this.#curlUnderShadowBar.style.height = `${geom.diag}px`
            this.#curlUnderShadowBar.style.transform = `translate3d(${ox.toFixed(2)}px, ${(oy - geom.diag / 2).toFixed(2)}px, 0) rotate(${geom.tiltDeg.toFixed(3)}deg)`
            this.#curlUnderShadowBar.style.opacity = geom.underShadowOpacity.toFixed(3)
            this.#curlUnderShadowBar.style.background = `linear-gradient(to right, rgba(${pal.shadowRgb}, ${pal.underShadowAlpha}), rgba(${pal.shadowRgb}, ${(pal.underShadowAlpha * 0.42).toFixed(3)}) 32%, rgba(${pal.shadowRgb}, ${(pal.underShadowAlpha * 0.12).toFixed(3)}) 68%, transparent)`
        } else {
            this.#curlUnderShadow.style.visibility = 'hidden'
            this.#curlUnderShadowBar.style.opacity = '0'
        }

        // Layer 2a: full-screen opaque top paper sheet (top margin + header + footer) clipped to unpeeled half-plane.
        if (this.#curlSheetTop) {
            this.#curlSheetTop.style.background = pal.paperBg
            this.#curlSheetTop.style.visibility = 'visible'
            this.#curlSheetTop.style.clipPath = geom.topClipPath
            this.#curlSheetTop.style.webkitClipPath = geom.topClipPath
        }

        // Layer 2b: 1:1 mirrored chapter content box clipped along the exact same fold line in local coordinates.
        const contentClip = computeCurlContentClipPath({
            xTop: geom.xTop,
            xBot: geom.xBot,
            sheetHeight: sheetH,
            contentLeft,
            contentTop,
            contentWidth: contentW,
            contentHeight: contentH,
            progress,
            direction,
        })
        this.#coverTrack.style.transform = `translate3d(${-topPageOffset}px, 0, 0)`
        this.#coverLayer.style.visibility = 'visible'
        this.#coverLayer.style.transform = ''
        this.#coverLayer.style.clipPath = contentClip
        this.#coverLayer.style.webkitClipPath = contentClip
        this.#coverShadow.style.opacity = '0'

        // Layer 2c: subtle inner paper-bend shading just inside the fold line on the unpeeled front sheet.
        if (this.#curlInnerCrease && this.#curlInnerCreaseBar) {
            if (geom.innerCreaseOpacity > 0.001) {
                this.#curlInnerCrease.style.visibility = 'visible'
                this.#curlInnerCrease.style.clipPath = geom.topClipPath
                this.#curlInnerCrease.style.webkitClipPath = geom.topClipPath
                this.#curlInnerCreaseBar.style.width = `${geom.innerCreaseWidth}px`
                this.#curlInnerCreaseBar.style.height = `${geom.diag}px`
                this.#curlInnerCreaseBar.style.transform = `translate3d(${(geom.foldCenterX - geom.innerCreaseWidth).toFixed(2)}px, ${(sheetH / 2 - geom.diag / 2).toFixed(2)}px, 0) rotate(${geom.tiltDeg.toFixed(3)}deg)`
                this.#curlInnerCreaseBar.style.opacity = geom.innerCreaseOpacity.toFixed(3)
                this.#curlInnerCreaseBar.style.background = `linear-gradient(to right, transparent 0%, rgba(${pal.shadowRgb}, ${(pal.innerCreaseAlpha * 0.35).toFixed(3)}) 55%, rgba(${pal.shadowRgb}, ${pal.innerCreaseAlpha.toFixed(3)}) 100%)`
            } else {
                this.#curlInnerCrease.style.visibility = 'hidden'
                this.#curlInnerCreaseBar.style.opacity = '0'
            }
        }

        // Layer 2d: subtle lifted paper-edge shadow onto the unpeeled front page (forward peel).
        if (geom.flapShadowOpacity > 0.001 && geom.flapEdgeStart) {
            const shadowW = 20
            this.#curlFlapShadowWrap.style.visibility = 'visible'
            this.#curlFlapShadow.style.width = `${shadowW}px`
            this.#curlFlapShadow.style.height = `${geom.flapEdgeLength.toFixed(2)}px`
            this.#curlFlapShadow.style.transform = `translate3d(${(geom.flapEdgeStart[0] - shadowW).toFixed(2)}px, ${geom.flapEdgeStart[1].toFixed(2)}px, 0) rotate(${geom.flapEdgeAngleDeg.toFixed(3)}deg)`
            this.#curlFlapShadow.style.opacity = geom.flapShadowOpacity.toFixed(3)
            this.#curlFlapShadow.style.background = `linear-gradient(to left, rgba(${pal.shadowRgb}, ${pal.flapShadowAlpha}), rgba(${pal.shadowRgb}, ${(pal.flapShadowAlpha * 0.35).toFixed(3)}) 45%, transparent)`
        } else {
            this.#curlFlapShadowWrap.style.visibility = 'hidden'
            this.#curlFlapShadow.style.opacity = '0'
        }

        // Layer 3: curled paper back-face flap with mirrored reversed bleed-through and cylindrical lighting.
        if (geom.flapClipPath && geom.flapWidth > 0.5) {
            const flapW = Math.ceil(geom.flapWidth) + 4
            const rollPct = Math.max(18, Math.min(100, (geom.rollWidth / flapW) * 100))
            const isBackward = direction === 'backward'
            this.#curlFlap.style.visibility = 'visible'
            this.#curlFlap.style.clipPath = geom.flapClipPath
            this.#curlFlap.style.webkitClipPath = geom.flapClipPath
            this.#curlFlapSurface.style.width = `${flapW}px`
            this.#curlFlapSurface.style.height = `${geom.diag}px`

            let surfaceOrigin
            let surfaceTransform
            let surfaceBg
            let lightingBg
            if (!isBackward) {
                const flatEnd = Math.max(0, 100 - rollPct)
                const crestPos = Math.max(0, 100 - rollPct * 0.52)
                const innerPos = Math.max(0, 100 - rollPct * 0.16)
                surfaceOrigin = '100% 50%'
                surfaceTransform = `translate3d(${(geom.foldCenterX - flapW).toFixed(2)}px, ${(sheetH / 2 - geom.diag / 2).toFixed(2)}px, 0) rotate(${geom.tiltDeg.toFixed(3)}deg)`
                surfaceBg = `linear-gradient(to right, ${pal.edge} 0%, ${pal.base} ${flatEnd.toFixed(1)}%, ${pal.highlight} ${crestPos.toFixed(1)}%, ${pal.base} ${innerPos.toFixed(1)}%, ${pal.shade} 100%)`
                lightingBg = `linear-gradient(to right, rgba(${pal.shadowRgb}, 0.05) 0%, transparent ${flatEnd.toFixed(1)}%, rgba(255, 255, 255, ${pal.flapSpecAlpha}) ${crestPos.toFixed(1)}%, transparent ${innerPos.toFixed(1)}%, rgba(${pal.shadowRgb}, ${pal.flapFoldShadeAlpha}) 100%)`
            } else {
                const innerPos = Math.min(100, rollPct * 0.16)
                const crestPos = Math.min(100, rollPct * 0.52)
                const flatStart = Math.min(100, rollPct)
                surfaceOrigin = '0% 50%'
                surfaceTransform = `translate3d(${geom.foldCenterX.toFixed(2)}px, ${(sheetH / 2 - geom.diag / 2).toFixed(2)}px, 0) rotate(${geom.tiltDeg.toFixed(3)}deg)`
                surfaceBg = `linear-gradient(to right, ${pal.shade} 0%, ${pal.base} ${innerPos.toFixed(1)}%, ${pal.highlight} ${crestPos.toFixed(1)}%, ${pal.base} ${flatStart.toFixed(1)}%, ${pal.edge} 100%)`
                lightingBg = `linear-gradient(to right, rgba(${pal.shadowRgb}, ${pal.flapFoldShadeAlpha}) 0%, transparent ${innerPos.toFixed(1)}%, rgba(255, 255, 255, ${pal.flapSpecAlpha}) ${crestPos.toFixed(1)}%, transparent ${flatStart.toFixed(1)}%, rgba(${pal.shadowRgb}, 0.06) 100%)`
            }

            this.#curlFlapSurface.style.transformOrigin = surfaceOrigin
            this.#curlFlapSurface.style.transform = surfaceTransform
            this.#curlFlapSurface.style.background = surfaceBg

            if (this.#curlFlapBleed) {
                if (this.#curlBleedTrack) {
                    this.#curlBleedTrack.style.transform = `translate3d(${-topPageOffset}px, 0, 0)`
                }
                this.#curlFlapBleed.style.transform = geom.reflectionMatrixCss
                this.#curlFlapBleed.style.opacity = this.#curlBleedReady ? String(pal.bleedOpacity) : '0'
                this.#curlFlapBleed.style.filter = 'blur(0.4px)'
            }

            if (this.#curlFlapLighting) {
                this.#curlFlapLighting.style.width = `${flapW}px`
                this.#curlFlapLighting.style.height = `${geom.diag}px`
                this.#curlFlapLighting.style.transformOrigin = surfaceOrigin
                this.#curlFlapLighting.style.transform = surfaceTransform
                this.#curlFlapLighting.style.background = lightingBg
            }
        } else {
            this.#curlFlap.style.visibility = 'hidden'
            this.#curlFlap.style.clipPath = ''
            this.#curlFlap.style.webkitClipPath = ''
        }
    }
    #applyDragOffset(nextOffset) {
        this.#dragOffset = nextOffset
        if (!nextOffset) {
            this.#clearDragTransform()
            return
        }
        if (typeof requestAnimationFrame !== 'function') {
            this.#renderDragOffset(nextOffset)
            return
        }
        this.#pendingDragOffset = nextOffset
        if (!this.#pendingDragRaf) {
            this.#pendingDragRaf = requestAnimationFrame(() => {
                this.#pendingDragRaf = 0
                if (this.#pendingDragOffset !== null) {
                    const value = this.#pendingDragOffset
                    this.#pendingDragOffset = null
                    this.#renderDragOffset(value)
                }
            })
        }
    }
    #renderDragOffset(nextOffset) {
        const moved = this.#view?.element
        if (!moved) return
        if (!nextOffset) {
            this.#clearDragTransform()
            return
        }
        const size = Math.max(1, this.size)
        if (this.#canUseCurlLayer()) {
            const curScroll = Math.round(this.#container.scrollLeft)
            const dir = nextOffset > 0 ? 1 : -1
            const p = Math.min(1, Math.abs(nextOffset) / size)
            this.#renderCurlFrame({
                curScroll,
                size,
                dir,
                p,
                yRatio: this.#activeCurlYRatio ?? DEFAULT_CURL_Y_RATIO,
            })
            return
        }
        if (this.#canUseCoverLayer()) {
            const curScroll = Math.round(this.#container.scrollLeft)
            const dir = nextOffset > 0 ? 1 : -1
            const p = Math.min(1, Math.abs(nextOffset) / size)
            const topPageOffset = dir > 0 ? curScroll : curScroll - size
            this.#coverTrack.style.transform = `translate3d(${-topPageOffset}px, 0, 0)`
            this.#coverLayer.style.visibility = 'visible'
            const topX = dir > 0 ? -p * size : (-1 + p) * size
            this.#coverLayer.style.transform = `translate3d(${topX}px, 0, 0)`
            this.#coverShadow.style.opacity = p > 0.01 && p < 0.99 ? '1' : '0'
            const viewWidth = Number.parseFloat(moved.style.width) || this.#container.scrollWidth
            moved.style.willChange = 'transform'
            moved.style.filter = ''
            moved.style.clipPath = computeCoverUnderlayClip({ curScroll, size, viewSize: viewWidth, dir })
            this.#container.style.background = this.#coverClip.style.background || this.#background.style.background
            if (dir > 0) {
                const underX = -size - 0.05 * size * (1 - p)
                moved.style.transform = `translate3d(${underX}px, 0, 0)`
                this.#coverDim.style.opacity = (0.08 * (1 - p)).toFixed(4)
            } else {
                const underX = -0.05 * size * p
                moved.style.transform = `translate3d(${underX}px, 0, 0)`
                this.#coverDim.style.opacity = (0.08 * p).toFixed(4)
            }
            return
        }
        moved.style.willChange = 'transform'
        moved.style.transform = this.scrollProp === 'scrollTop'
            ? `translate3d(0, ${-nextOffset}px, 0)`
            : `translate3d(${-nextOffset}px, 0, 0)`
        const profile = getPageTurnProfile(this.#turnStyle)
        if (profile.shadow && this.scrollProp === 'scrollLeft') {
            const p = Math.min(1, Math.abs(nextOffset) / size)
            const seamX = nextOffset > 0 ? size - nextOffset : -nextOffset
            this.#seamShadow.style.transform = `translate3d(${seamX}px, 0, 0)`
            this.#seamShadow.style.opacity = String((Math.sin(p * Math.PI) * 0.55).toFixed(3))
        } else {
            this.#seamShadow.style.opacity = '0'
        }
    }
    scrollBy(dx, dy) {
        // LANTERN: a drag landing inside the 260ms turn animation must first
        // settle it — its forwards-fill transform is still displacing the view,
        // and adding a drag transform under it would move the content twice.
        this.#settleScrollAnim?.()
        if (this.#dragOffset === 0) {
            this.#syncCoverMirrorNow()
            if (!this.#touchState && !this.scrolled) this.#updateSheetMetrics()
        }
        const delta = this.#vertical ? dy : dx
        const element = this.#container
        const { scrollProp, size } = this
        const [offset, a, b] = this.#scrollBounds ?? [element[scrollProp], this.atStart ? 0 : size, this.atEnd ? 0 : size]
        const rtl = this.#rtl
        const min = rtl ? offset - b : offset - a
        const max = rtl ? offset + a : offset + b
        // LANTERN: drag the view element on the compositor via translate3d
        // instead of writing `scrollLeft` on every touchmove (which repaints
        // the whole CSS multi-column layer per frame and leaves `scrollLeft`
        // misaligned if a gesture is interrupted). `scrollProp` is written once
        // on settle (`#animateScrollTo` → `land()`).
        const cur = element[scrollProp] + this.#dragOffset
        const clamped = Math.max(min, Math.min(max, cur + delta))
        this.#applyDragOffset(clamped - element[scrollProp])
    }
    #cancelTouchDrag() {
        this.#cancelPendingDragFrame()
        const hadDrag = this.#touchScrolled || this.#dragOffset !== 0
        const targetPage = Number.isFinite(this.#touchState?.startPage)
            ? this.#touchState.startPage
            : this.page
        this.#touchScrolled = false
        this.#touchState = null
        if (!hadDrag) {
            this.#healMisalignedScroll()
            return
        }
        void this.#scrollToPage(targetPage, 'snap')
    }
    snap(vx, vy) {
        this.#flushPendingDragFrame()
        const velocity = this.#vertical ? vy : vx
        const [offset, a, b] = this.#scrollBounds ?? [this.#container[this.scrollProp], this.atStart ? 0 : this.size, this.atEnd ? 0 : this.size]
        const { start, end, pages, size } = this
        const min = Math.abs(offset) - a
        const max = Math.abs(offset) + b
        const page = resolveSnapPage({
            start,
            end,
            size,
            min,
            max,
            dragOffset: this.#dragOffset,
            velocity,
            rtl: this.#rtl,
            startPage: this.#touchState?.startPage,
            turnStyle: this.#turnStyle,
        })
        this.#touchState = null

        this.#scrollToPage(page, 'snap', false, velocity).then(() => {
            const dir = page <= 0 ? -1 : page >= pages - 1 ? 1 : null
            if (dir) return this.#goTo({
                index: this.#adjacentIndex(dir),
                anchor: dir < 0 ? () => 1 : () => 0,
            })
        })
    }
    // LANTERN: see #edgePull / EdgePull. Reads scroll metrics directly on
    // `#container` instead of `this.viewSize`/`this.end` (`getBoundingClientRect`)
    // so scrolled-mode touchmove never forces synchronous layout per frame.
    #pullAtEdge(delta, source) {
        if (!this.scrolled || this.#locked || !this.#view || !delta) return
        const el = this.#container
        const atStart = this.#vertical
            ? Math.abs(el.scrollLeft) <= 0
            : el.scrollTop <= 0
        const atEnd = this.#vertical
            ? el.scrollWidth - (Math.abs(el.scrollLeft) + el.clientWidth) <= 2
            : el.scrollHeight - (el.scrollTop + el.clientHeight) <= 2
        const dir = this.#edgePull.push(delta, {
            atStart,
            atEnd,
            hasPrev: this.#adjacentIndex(-1) != null,
            hasNext: this.#adjacentIndex(1) != null,
            // `chapter-join="pause"`: the reader asked to stop at a chapter's
            // end, so it takes a deliberate push, about three times as far.
            threshold: (source === 'touch' ? 96 : 320)
                * (this.getAttribute('chapter-join') === 'pause' ? 3 : 1),
            now: performance.now(),
        })
        if (dir > 0) this.next()
        else if (dir < 0) this.prev()
    }
    #onTouchStart(e) {
        if (e.touches.length > 1) {
            if (this.#touchState) this.#touchState.pinched = true
            if (!this.scrolled) this.#cancelTouchDrag()
            return
        }
        const touch = e.changedTouches[0]
        if (!touch) return
        const sel = this.#view?.document?.getSelection?.()
        const selecting = Boolean(sel && !sel.isCollapsed)
        if (this.#isScrollSnapActive()) {
            this.#settleScrollAnim?.()
            this.#clearSnapSettleTimer()
            this.#snapTouchActive = true
            this.#snapExpectedOffset = null
            this.#snapLanding = null
            if (this.#snapHold) this.#snapHold.touched = true
            this.#touchState = {
                id: touch.identifier,
                startX: touch.screenX,
                startY: touch.screenY,
                x: touch.screenX, y: touch.screenY,
                t: e.timeStamp,
                vx: 0, vy: 0,
                axisLock: null,
                selecting,
                pinched: isViewportZoomed(globalThis.visualViewport?.scale),
                startPage: this.page,
                scrollSnap: true,
            }
            return
        }
        const inIframe = Boolean(this.#view?.document && e.target?.ownerDocument === this.#view.document)
        const metrics = !this.scrolled ? this.#updateSheetMetrics() : null
        const topRect = !this.scrolled && !inIframe && this.#top?.getBoundingClientRect
            ? this.#top.getBoundingClientRect()
            : null
        const curlHeight = metrics?.sheetH || topRect?.height || this.#lastLayout?.height || this.#container?.clientHeight || 1
        // Convert clientY to full-sheet #top coordinates cleanly for both in-iframe and host touches.
        const curlTop = inIframe ? -(metrics?.contentTop ?? 0) : (topRect?.top ?? 0)
        const initialYRatio = Number.isFinite(touch.clientY) && curlHeight > 0
            ? clampCurlYRatio((touch.clientY - curlTop) / curlHeight)
            : DEFAULT_CURL_Y_RATIO
        this.#touchState = {
            id: touch.identifier,
            startX: touch.screenX,
            startY: touch.screenY,
            x: touch.screenX, y: touch.screenY,
            t: e.timeStamp,
            vx: 0, vy: 0,
            axisLock: null,
            selecting,
            pinched: isViewportZoomed(globalThis.visualViewport?.scale),
            // Lantern: the page the swipe starts from (see snap()).
            startPage: this.scrolled ? null : this.page,
            curlTop,
            curlHeight,
            curlYRatio: initialYRatio,
        }
    }
    #onPinchGesture(e) {
        if (!shouldBlockReflowPinch({ coarsePointer: isCoarseTouchPointer(), isGestureEvent: true })) return
        if (e.cancelable) e.preventDefault()
        if (this.#touchState) this.#touchState.pinched = true
        if (!this.scrolled) this.#cancelTouchDrag()
    }
    #onTouchMove(e) {
        const state = this.#touchState
        const touchCount = e.touches?.length ?? 0
        if (touchCount > 1) {
            if (state) state.pinched = true
            if (!this.scrolled) this.#cancelTouchDrag()
            return
        }
        if (!state || state.pinched || state.selecting || state.axisLock === 'cross') return
        if (isViewportZoomed(globalThis.visualViewport?.scale)) {
            state.pinched = true
            if (!this.scrolled) this.#cancelTouchDrag()
            return
        }
        if (this.scrolled) {
            // LANTERN: the container scrolls natively; only watch for a push
            // past either end of the section.
            const y = e.changedTouches[0]?.screenY
            if (e.touches.length === 1 && Number.isFinite(y) && Number.isFinite(state.y)) {
                const dy = state.y - y
                state.y = y
                this.#pullAtEdge(dy, 'touch')
            }
            return
        }
        // LANTERN: when native CSS `scroll-snap` is active, the browser's
        // UI-process compositor drives horizontal scrolling at 120Hz directly;
        // JS performs zero per-frame touchmove work.
        if (this.#isScrollSnapActive()) return
        // LANTERN: non-slide animations (cover/book/vertical/fade/none) are
        // driven by `useReaderInteractions`'s swipe tracker + `page-turn-transition`;
        // running paginator drag on top of them causes double turns and fighting
        // snapshots.
        if (!this.hasAttribute('animated') || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return
        const touch = Array.from(e.changedTouches).find(t => t.identifier === state.id) ?? e.changedTouches[0]
        if (!touch) return
        const x = touch.screenX, y = touch.screenY
        if (state.axisLock === null) {
            const totalDx = state.startX - x
            const totalDy = state.startY - y
            const decision = classifyTouchDragAxis({
                totalPrimary: this.#vertical ? totalDy : totalDx,
                totalCross: this.#vertical ? totalDx : totalDy,
            })
            if (decision === 'pending') return
            if (decision === 'cross') {
                state.axisLock = 'cross'
                return
            }
            // Lock onto page-turn axis and re-anchor at the lock point so the
            // page begins gliding smoothly from 0px without an 8px jump.
            state.axisLock = 'page'
            state.x = x
            state.y = y
            state.t = e.timeStamp
            if (Number.isFinite(touch.clientY) && state.curlHeight > 0) {
                state.curlYRatio = clampCurlYRatio((touch.clientY - state.curlTop) / state.curlHeight)
            }
            this.#activeCurlYRatio = state.curlYRatio
            this.#syncCoverMirrorNow()
            this.#touchScrolled = true
            return
        }
        const dx = state.x - x, dy = state.y - y
        const dt = e.timeStamp - state.t
        state.x = x
        state.y = y
        state.t = e.timeStamp
        if (Number.isFinite(touch.clientY) && state.curlHeight > 0) {
            state.curlYRatio = clampCurlYRatio((touch.clientY - state.curlTop) / state.curlHeight)
            this.#activeCurlYRatio = state.curlYRatio
        }
        state.vx = updateTouchVelocity({ prevVelocity: state.vx, delta: dx, dt })
        state.vy = updateTouchVelocity({ prevVelocity: state.vy, delta: dy, dt })
        this.#touchScrolled = true
        this.scrollBy(dx, dy)
    }
    #onTouchEnd(e) {
        if (this.scrolled) {
            this.#touchScrolled = false
            this.#touchState = null
            return
        }
        if (this.#isScrollSnapActive()) {
            const state = this.#touchState
            if (e?.touches?.length > 0 && state && Array.from(e.touches).some(t => t.identifier === state.id)) return
            this.#snapTouchActive = false
            this.#touchScrolled = false
            this.#touchState = null
            if (this.#snapScrollDirty) {
                this.#clearSnapSettleTimer()
                this.#snapSettleTimer = setTimeout(() => {
                    this.#snapSettleTimer = 0
                    this.#onNativeScrollSnapSettled()
                }, 120)
            }
            return
        }
        // Wait until the primary dragged finger lifts (or no fingers remain).
        const state = this.#touchState
        if (e?.touches?.length > 0 && state && Array.from(e.touches).some(t => t.identifier === state.id)) return
        const hadDrag = this.#touchScrolled || this.#dragOffset !== 0
        this.#touchScrolled = false
        // LANTERN: a plain tap (no drag) must NOT call snap(0, 0) — that used
        // to trigger getVisibleRange() + relocate on every tap and cancel
        // in-flight turn animations.
        if (!hadDrag) {
            this.#touchState = null
            return
        }
        // Always settle a started drag back to an aligned page, even if
        // visualViewport.scale drifted slightly during the gesture.
        if (state?.pinched || isViewportZoomed(globalThis.visualViewport?.scale)) {
            const targetPage = Number.isFinite(state?.startPage) ? state.startPage : this.page
            this.#touchState = null
            void this.#scrollToPage(targetPage, 'snap')
            return
        }
        const vx = state?.vx ?? 0
        const vy = state?.vy ?? 0
        this.snap(vx, vy)
    }
    #onTouchCancel() {
        if (this.scrolled) {
            this.#touchScrolled = false
            this.#touchState = null
            return
        }
        if (this.#isScrollSnapActive()) {
            this.#snapTouchActive = false
            this.#touchScrolled = false
            this.#touchState = null
            if (this.#snapScrollDirty) {
                this.#clearSnapSettleTimer()
                this.#snapSettleTimer = setTimeout(() => {
                    this.#snapSettleTimer = 0
                    this.#onNativeScrollSnapSettled()
                }, 120)
            }
            return
        }
        this.#cancelTouchDrag()
    }
    #onPointerCancel() {
        if (this.scrolled) return
        if (this.#touchScrolled || this.#dragOffset !== 0 || this.#settleScrollAnim) {
            this.#cancelTouchDrag()
        }
    }
    // allows one to process rects as if they were LTR and horizontal
    #getRectMapper() {
        if (this.scrolled) {
            const size = this.viewSize
            const margin = this.#margin
            return this.#vertical
                ? ({ left, right }) =>
                    ({ left: size - right - margin, right: size - left - margin })
                : ({ top, bottom }) => ({ left: top + margin, right: bottom + margin })
        }
        const pxSize = this.pages * this.size
        return this.#rtl
            ? ({ left, right }) =>
                ({ left: pxSize - right, right: pxSize - left })
            : this.#vertical
                ? ({ top, bottom }) => ({ left: top, right: bottom })
                : f => f
    }
    async #scrollToRect(rect, reason) {
        if (this.scrolled) {
            const offset = this.#getRectMapper()(rect).left - this.#margin
            return this.#scrollTo(offset, reason)
        }
        const offset = this.#getRectMapper()(rect).left
        return this.#scrollToPage(Math.floor(offset / this.size) + (this.#rtl ? -1 : 1), reason)
    }
    async #scrollTo(offset, reason, smooth, velocity = 0) {
        this.#flushPendingAfterScroll()
        const element = this.#container
        const { scrollProp, size } = this
        const targetOffset = !this.scrolled && Number.isFinite(offset) ? Math.round(offset) : offset
        if (element[scrollProp] === targetOffset && !this.#dragOffset) {
            // The browser can re-snap to the target by itself after a rotation.
            if (this.#snapLanding) this.#snapLanding.offset = targetOffset
            this.#scrollBounds = [targetOffset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return
        }
        // FIXME: vertical-rl only, not -lr
        const finalOffset = this.scrolled && this.#vertical ? -targetOffset : targetOffset
        // LANTERN: a turn asked to finish (`finishTurn`) lands without animating.
        const animate = (reason === 'snap' || smooth) && this.hasAttribute('animated')
            && !this.#finishRequested
        if (this.#isScrollSnapActive()) {
            if (animate)
                return this.#animateNativeScrollSnapTo(finalOffset, reason)
            this.#settleScrollAnim?.()
            this.#clearSnapSettleTimer()
            this.#clearDragTransform()
            this.#writeScrollOffset(finalOffset)
            this.#scrollBounds = [finalOffset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return
        }
        if (animate)
            return this.#animateScrollTo(finalOffset, reason, velocity)
        else {
            // LANTERN: same as scrollBy — land any in-flight turn animation
            // before the direct write, or the leftover transform displaces
            // the freshly scrolled content until its fill is removed.
            this.#settleScrollAnim?.()
            this.#clearDragTransform()
            this.#writeScrollOffset(finalOffset)
            this.#scrollBounds = [finalOffset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        }
    }
    // LANTERN: Native 120Hz smooth scroll for programmatic turns (tap-zone,
    // keyboard, next/prev) while experimental CSS `scroll-snap` is active.
    #animateNativeScrollSnapTo(offset, reason) {
        const element = this.#container
        const { scrollProp, size } = this
        this.#settleScrollAnim?.()
        this.#clearSnapSettleTimer()
        const targetOffset = Number.isFinite(offset) ? Math.round(offset) : offset
        const curScroll = Math.round(element[scrollProp])
        const deferAfterScroll = reason === 'page' || reason === 'snap'
        const land = () => {
            this.#snapProgrammaticAnim = false
            this.#writeScrollOffset(targetOffset)
            this.#scrollBounds = [targetOffset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            if (deferAfterScroll) this.#scheduleAfterScroll(reason)
            else this.#afterScroll(reason)
        }
        const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
        if (curScroll === targetOffset || document.hidden || reducedMotion || typeof element.scrollTo !== 'function') {
            land()
            return Promise.resolve()
        }
        this.#snapProgrammaticAnim = true
        return new Promise(resolve => {
            let settled = false
            let timer = 0
            const cleanup = () => {
                element.removeEventListener('scrollend', onScrollEnd)
                element.removeEventListener('scroll', onScroll)
                if (timer) {
                    clearTimeout(timer)
                    timer = 0
                }
            }
            const settle = () => {
                if (settled) return
                settled = true
                if (this.#settleScrollAnim === settle) this.#settleScrollAnim = null
                cleanup()
                land()
                resolve()
            }
            const onScrollEnd = () => settle()
            const onScroll = () => {
                if (Math.abs(element[scrollProp] - targetOffset) <= 1) {
                    if (timer) clearTimeout(timer)
                    timer = setTimeout(settle, 32)
                }
            }
            this.#settleScrollAnim = settle
            element.addEventListener('scrollend', onScrollEnd, { once: true })
            element.addEventListener('scroll', onScroll, { passive: true })
            timer = setTimeout(settle, 420)
            try {
                element.scrollTo({ left: targetOffset, behavior: 'smooth' })
            } catch {
                settle()
            }
        })
    }
    // LANTERN: GPU-composited page turns for P2 (cover), P1 (slide), and P3
    // (light). Always a single continuous Web Animation from the live drag
    // position (or 0 on tap/keyboard) to the target page, with zero two-stage
    // mid-turn stall and zero View Transition screenshots. `scrollProp` is
    // written once on `land()`, and `#afterScroll` (page readout & progress
    // persistence) is deferred to the next frame so the landing frame stays
    // drop-free.
    #animateScrollTo(offset, reason, velocity = 0) {
        const element = this.#container
        const moved = this.#view?.element
        const { scrollProp, size } = this
        // A turn arriving mid-flight settles the previous one at its target,
        // bookkeeping included, so two turns never fight over the same frame.
        this.#settleScrollAnim?.()
        this.#cancelPendingDragFrame()
        const startDrag = this.#dragOffset
        if (startDrag === 0) this.#syncCoverMirrorNow()
        const curScroll = !this.scrolled ? Math.round(element[scrollProp]) : element[scrollProp]
        const targetOffset = !this.scrolled && Number.isFinite(offset) ? Math.round(offset) : offset
        const delta = targetOffset - curScroll
        const deferAfterScroll = reason === 'page' || reason === 'snap'
        const land = () => {
            // A curl turn that lands on another page keeps the landed page's
            // printed footer up until the host catches up; a snap-back lands
            // where the outer footer already is.
            this.#curlHoldDir = !document.hidden && this.#curlActive && targetOffset !== curScroll
                ? Math.sign(targetOffset - curScroll)
                : 0
            this.#clearDragTransform()
            this.#curlHoldDir = 0
            this.#writeScrollOffset(targetOffset)
            this.#scrollBounds = [targetOffset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            if (deferAfterScroll) this.#scheduleAfterScroll(reason)
            else this.#afterScroll(reason)
        }
        const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
        const useCurlAnim = this.#canUseCurlLayer() && Math.abs(delta) <= Math.max(1, size) + 2
        if ((delta === startDrag) || !moved || document.hidden || reducedMotion || (!useCurlAnim && typeof moved.animate !== 'function') || (useCurlAnim && typeof requestAnimationFrame !== 'function')) {
            land()
            return Promise.resolve()
        }
        const turnStyle = this.#turnStyle
        const profile = getPageTurnProfile(turnStyle)
        const pageSize = Math.max(1, size)
        const remainFraction = Math.min(1, Math.abs(delta - startDrag) / pageSize)
        const duration = computeSettleDuration({ turnStyle, remainFraction, velocity })

        // Hand the current drag offset smoothly to the animation driver without
        // a duplicate inline transform underneath it.
        const curlYRatio = this.#activeCurlYRatio ?? DEFAULT_CURL_Y_RATIO
        this.#dragOffset = 0

        if (useCurlAnim) {
            this.#updateSheetMetrics()
            const dir = delta !== 0 ? Math.sign(delta) : (startDrag !== 0 ? Math.sign(startDrag) : 1)
            const startP = Math.max(0, Math.min(1, (startDrag * dir) / pageSize))
            const endP = Math.max(0, Math.min(1, (delta * dir) / pageSize))
            return new Promise(resolve => {
                let rafId = 0
                let startTime = null
                let settled = false
                const settle = () => {
                    if (settled) return
                    settled = true
                    if (this.#settleScrollAnim === settle) this.#settleScrollAnim = null
                    if (rafId) {
                        cancelAnimationFrame(rafId)
                        rafId = 0
                    }
                    land()
                    resolve()
                }
                this.#settleScrollAnim = settle
                const step = now => {
                    if (settled) return
                    if (document.hidden) {
                        settle()
                        return
                    }
                    if (startTime === null) startTime = now
                    const t = duration > 0 ? Math.min(1, Math.max(0, (now - startTime) / duration)) : 1
                    const p = startP + (endP - startP) * easeOutCurl(t)
                    this.#renderCurlFrame({ curScroll, size: pageSize, dir, p, yRatio: curlYRatio })
                    if (t < 1) rafId = requestAnimationFrame(step)
                    else settle()
                }
                this.#renderCurlFrame({ curScroll, size: pageSize, dir, p: startP, yRatio: curlYRatio })
                rafId = requestAnimationFrame(step)
            })
        }

        const anims = []

        if (this.#canUseCoverLayer() && Math.abs(delta) <= pageSize + 2) {
            const dir = delta !== 0 ? Math.sign(delta) : (startDrag !== 0 ? Math.sign(startDrag) : 1)
            const startP = Math.max(0, Math.min(1, (startDrag * dir) / pageSize))
            const endP = Math.max(0, Math.min(1, (delta * dir) / pageSize))
            const topPageOffset = dir > 0 ? curScroll : curScroll - pageSize
            this.#coverTrack.style.transform = `translate3d(${-topPageOffset}px, 0, 0)`
            this.#coverLayer.style.visibility = 'visible'
            this.#coverLayer.style.transform = ''
            const viewWidth = Number.parseFloat(moved.style.width) || this.#container.scrollWidth
            moved.style.clipPath = computeCoverUnderlayClip({ curScroll, size: pageSize, viewSize: viewWidth, dir })
            moved.style.transform = ''
            moved.style.filter = ''
            this.#container.style.background = this.#coverClip.style.background || this.#background.style.background
            this.#container.style.filter = ''

            const topFrom = dir > 0 ? -startP * pageSize : (-1 + startP) * pageSize
            const topTo = dir > 0 ? -endP * pageSize : (-1 + endP) * pageSize
            const underFromX = dir > 0
                ? -pageSize - 0.05 * pageSize * (1 - startP)
                : -0.05 * pageSize * startP
            const underToX = dir > 0
                ? -pageSize - 0.05 * pageSize * (1 - endP)
                : -0.05 * pageSize * endP
            const underFromBri = dir > 0 ? 0.92 + 0.08 * startP : 1 - 0.08 * startP
            const underToBri = dir > 0 ? 0.92 + 0.08 * endP : 1 - 0.08 * endP

            const timing = { duration, easing: profile.easing, fill: 'forwards' }
            anims.push(this.#coverLayer.animate(
                [{ transform: `translate3d(${topFrom}px, 0, 0)` }, { transform: `translate3d(${topTo}px, 0, 0)` }],
                timing,
            ))
            anims.push(moved.animate(
                [
                    { transform: `translate3d(${underFromX}px, 0, 0)` },
                    { transform: `translate3d(${underToX}px, 0, 0)` },
                ],
                timing,
            ))
            anims.push(this.#coverDim.animate(
                [
                    { opacity: (1 - underFromBri).toFixed(4) },
                    { opacity: (1 - underToBri).toFixed(4) },
                ],
                timing,
            ))
            anims.push(this.#coverShadow.animate(
                [
                    { opacity: startP > 0.01 && startP < 0.99 ? 1 : 0.7 },
                    { opacity: 1, offset: 0.45 },
                    { opacity: 0 },
                ],
                { duration, easing: 'linear', fill: 'forwards' },
            ))
        } else {
            const translate = scrollProp === 'scrollTop'
                ? d => `translate3d(0, ${d}px, 0)`
                : d => `translate3d(${d}px, 0, 0)`
            moved.style.transform = ''
            moved.style.filter = ''
            const timing = { duration, easing: profile.easing, fill: 'forwards' }
            anims.push(moved.animate(
                [{ transform: translate(-startDrag) }, { transform: translate(-delta) }],
                timing,
            ))
            if (profile.shadow && scrollProp === 'scrollLeft') {
                const startSeam = (delta !== 0 ? delta : startDrag) > 0 ? pageSize - startDrag : -startDrag
                const endSeam = (delta !== 0 ? delta : startDrag) > 0 ? pageSize - delta : -delta
                anims.push(this.#seamShadow.animate(
                    [
                        { transform: `translate3d(${startSeam}px, 0, 0)`, opacity: 0.45 },
                        { transform: `translate3d(${endSeam}px, 0, 0)`, opacity: 0 },
                    ],
                    timing,
                ))
            }
        }

        const anim = anims[0]
        return new Promise(resolve => {
            const settle = () => {
                if (this.#settleScrollAnim !== settle) return
                this.#settleScrollAnim = null
                anim.onfinish = null
                anim.oncancel = null
                for (const a of anims) {
                    a.onfinish = null
                    a.oncancel = null
                    a.cancel()
                }
                land()
                resolve()
            }
            this.#settleScrollAnim = settle
            anim.onfinish = settle
            anim.oncancel = settle
        })
    }
    async #scrollToPage(page, reason, smooth, velocity = 0) {
        const offset = this.size * (this.#rtl ? -page : page)
        return this.#scrollTo(offset, reason, smooth, velocity)
    }
    async scrollToAnchor(anchor, select) {
        return this.#scrollToAnchor(anchor, select ? 'selection' : 'navigation')
    }
    // LANTERN: 'anchor' is a relayout going back to where it was; 'follow' is
    // the page going after the reader's own keyboard selection or focus.
    async #scrollToAnchor(anchor, reason = 'anchor') {
        this.#anchor = anchor
        const rects = uncollapse(anchor)?.getClientRects?.()
        // if anchor is an element or a range
        if (rects) {
            // when the start of the range is immediately after a hyphen in the
            // previous column, there is an extra zero width rect in that column
            const rect = Array.from(rects)
                .find(r => r.width > 0 && r.height > 0) || rects[0]
            if (!rect) return
            await this.#scrollToRect(rect, reason)
            return
        }
        // if anchor is a fraction
        if (this.scrolled) {
            await this.#scrollTo(anchor * this.viewSize, reason)
            return
        }
        const { pages } = this
        if (!pages) return
        const textPages = Math.max(1, pages - 2)
        const newPage = Math.round(anchor * (textPages - 1))
        await this.#scrollToPage(newPage + 1, reason)
    }
    #getVisibleRange() {
        if (this.scrolled) return getVisibleRange(this.#view.document,
            this.start + this.#margin, this.end - this.#margin, this.#getRectMapper())
        const size = this.#rtl ? -this.size : this.size
        return getVisibleRange(this.#view.document,
            this.start - size, this.end - size, this.#getRectMapper())
    }
    #afterScroll(reason) {
        // LANTERN: a section whose document has no <body> yet (still loading,
        // or being torn down as the book closes) shows nothing, so there is no
        // visible range to read. `getVisibleRange` walks `doc.body` and would
        // throw "Failed to execute 'createTreeWalker' on 'Document': parameter
        // 1 is not of type 'Node'", an unhandled rejection of the scroll that
        // got here (seen in the Android smoke run of 2026-12-05).
        if (!this.#view?.document?.body) return
        // LANTERN: while the next section lays out, `#index` still names the
        // one before it, so a relocate now would pair the old index with the
        // new document's text. The section's own navigation scroll follows.
        if (this.#sectionLoading) return
        const range = this.#getVisibleRange()
        // LANTERN: a relayout of the open section (a gloss or a font that
        // changed line heights) scrolls back to the anchor. When that leaves
        // the same text on the same page, nothing moved: no relocate, so the
        // reading position is not saved again and the screen being read is
        // not closed and reopened.
        const last = this.#lastVisibleRange
        const unmoved = (reason === 'anchor' || reason === 'follow') && last && range
            && this.#index === this.#lastRelocate?.index
            && this.pages === this.#lastRelocate?.pages
            && this.page === this.#lastRelocate?.page
            && last.startContainer === range.startContainer
            && last.startOffset === range.startOffset
            && last.endContainer === range.endContainer
            && last.endOffset === range.endOffset
        this.#lastVisibleRange = range
        // don't set new anchor if relocation was to scroll to anchor
        if (reason !== 'selection' && reason !== 'navigation'
            && reason !== 'anchor' && reason !== 'follow')
            this.#anchor = range
        else this.#justAnchored = performance.now()

        if (unmoved) return
        const index = this.#index
        // LANTERN: no section is on screen yet, so there is nothing to relocate
        // to. `#display` assigns `#index` only after its promise resolves, but
        // `#createView` wires `onExpand` immediately, so the first
        // `columnize → expand → onExpand → #scrollToAnchor` chain can reach
        // here while `#index` is still its initial -1. Listeners take the index
        // as a real section: `View.getCFI` reads `book.sections[index].cfi` and
        // throws "Cannot read properties of undefined (reading 'cfi')".
        if (index < 0) return
        const detail = { reason, range, index }
        if (this.scrolled) {
            detail.fraction = this.viewSize > 0
                ? Math.max(0, Math.min(1, this.start / this.viewSize))
                : 0
        } else if (this.pages > 0) {
            const { page, pages } = this
            this.#header.style.visibility = page > 1 ? 'visible' : 'hidden'
            const { fraction, size } = computePaginatedRelocateMetrics({ page, pages })
            detail.fraction = fraction
            detail.size = size
        } else {
            detail.fraction = 0
            detail.size = 1
        }
        this.#lastRelocate = { index, pages: this.pages, page: this.page }
        if (this.#curlMarginalHold) this.#curlMarginalHold.relocated = true
        this.dispatchEvent(new CustomEvent('relocate', { detail }))
    }
    async #display(promise) {
        const { index, src, anchor, onLoad, select, hold = 0 } = await promise
        const hasFocus = this.#view?.document?.hasFocus()
        const held = src && hold ? this.#holdOutgoingView() : null
        try {
            await this.#displaySection({ index, src, anchor, onLoad, select })
        } finally {
            if (held) await this.#releaseHeldView(held, hold)
        }
        this.#sectionPrefetch.settle(this.#adjacentIndex(1) ?? null)
        if (hasFocus) this.focusView()
    }
    async #displaySection({ index, src, anchor, onLoad, select }) {
        if (src) try {
            this.#sectionLoading = true
            this.#sectionSrc = src
            this.#coverReady = false
            this.#coverDirty = true
            this.#disconnectCoverObserver()
            const view = this.#createView()
            const afterLoad = doc => {
                if (doc.head) {
                    const $styleBefore = doc.createElement('style')
                    doc.head.prepend($styleBefore)
                    const $style = doc.createElement('style')
                    doc.head.append($style)
                    this.#styleMap.set(doc, [$styleBefore, $style])
                }
                onLoad?.({ doc, index })
            }
            const beforeRender = this.#beforeRender.bind(this)
            // Install the target-document load listener and assign src before
            // connecting the iframe. Chromium can otherwise deliver the
            // iframe's initial about:blank load to the chapter listener.
            const loading = view.load(src, afterLoad, beforeRender)
            this.#container.append(view.element)
            await loading
            this.dispatchEvent(new CustomEvent('create-overlayer', {
                detail: {
                    doc: view.document, index,
                    attach: overlayer => view.overlayer = overlayer,
                },
            }))
            this.#view = view
        } finally {
            this.#sectionLoading = false
        }
        this.#index = index
        this.removeAttribute('data-scroll-snap-selecting')
        this.#syncSnapTrack()
        const target = anchorTarget(anchor, this.#view.document, error =>
            this.dispatchEvent(new CustomEvent('stale-anchor', { detail: { index, error } })))
        await this.scrollToAnchor(target, select)
        this.#scheduleCoverSync()
    }
    // LANTERN: a page turn past a chapter's edge used to slide into the
    // blank edge page and only then load the next chapter, so the reader saw
    // an empty page for the whole turn and the load. Instead the outgoing
    // view stays pinned where it is, showing the page the reader was on,
    // while the next chapter loads and lays out underneath; then it turns
    // away (`#releaseHeldView`). Horizontal paginated books only, as the
    // cover and curl layers.
    #canHoldAcrossSections(dir) {
        return !this.scrolled && !this.#vertical && !this.#rtl
            && this.scrollProp === 'scrollLeft'
            && !this.#isScrollSnapActive()
            && this.#adjacentIndex(dir) != null
    }
    #holdOutgoingView() {
        const element = this.#view?.element
        if (!element?.isConnected || !this.#containerWrap) return null
        this.#settleScrollAnim?.()
        this.#clearDragTransform()
        const box = computeHeldViewBox({
            view: this.#boxOf(element),
            port: this.#boxOf(this.#container),
            wrap: this.#boxOf(this.#containerWrap),
        })
        if (!(box.width > 0) || !(box.height > 0)) return null
        // `#container` is not positioned, so the pinned view is placed in
        // `#container-wrap`: it no longer scrolls with the container or adds
        // to its width, and the iframe is not moved (which would reload it).
        Object.assign(element.style, {
            position: 'absolute',
            boxSizing: 'border-box',
            margin: '0',
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
            clipPath: `inset(0 ${box.clip.right}px 0 ${box.clip.left}px)`,
            zIndex: '1',
            pointerEvents: 'none',
            willChange: 'transform',
        })
        // The book's own background may be transparent; the next chapter
        // must not show through the page that hides it.
        const background = this.#background?.style.background
            || this.#coverClip?.style.background
            || getComputedStyle(this).getPropertyValue('--color-bg-surface').trim()
        if (background) element.style.background = background
        this.#heldView = element
        return element
    }
    async #releaseHeldView(element, dir) {
        const done = () => {
            if (this.#heldView === element) this.#heldView = null
            element.remove()
        }
        const moved = this.#view?.element
        const style = this.getAttribute('turn-style')
        const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
        const width = this.size
        if (!moved || moved === element || style === 'none' || !this.hasAttribute('animated')
            || this.#finishRequested || document.hidden || reducedMotion
            || typeof element.animate !== 'function' || !(width > 0)) {
            done()
            return
        }
        // Cover and curl: the page in view lifts off and uncovers the next.
        // Slide and light: both pages move together.
        const turnStyle = this.#turnStyle
        const profile = getPageTurnProfile(turnStyle)
        const timing = {
            duration: computeSettleDuration({ turnStyle, remainFraction: 1, velocity: 0 }),
            easing: profile.easing,
            fill: 'forwards',
        }
        const anims = [element.animate(
            [{ transform: 'translate3d(0, 0, 0)' }, { transform: `translate3d(${-dir * width}px, 0, 0)` }],
            timing,
        )]
        if (turnStyle === 'slide' || turnStyle === 'light') anims.push(moved.animate(
            [{ transform: `translate3d(${dir * width}px, 0, 0)` }, { transform: 'translate3d(0, 0, 0)' }],
            timing,
        ))
        await new Promise(resolve => {
            const settle = () => {
                if (this.#settleScrollAnim === settle) this.#settleScrollAnim = null
                for (const anim of anims) {
                    anim.onfinish = null
                    anim.oncancel = null
                    anim.cancel()
                }
                done()
                resolve()
            }
            // `finishTurn`, a drag, or the next turn lands it at once.
            this.#settleScrollAnim = settle
            anims[0].onfinish = settle
            anims[0].oncancel = settle
        })
        if (this.#coverDirty) this.#scheduleCoverSync()
    }
    #canGoToIndex(index) {
        return index >= 0 && index <= this.sections.length - 1
    }
    async #goTo({ index, anchor, select, hold = 0 }) {
        if (index === this.#index) await this.#display({ index, anchor, select })
        else {
            const oldIndex = this.#index
            const onLoad = detail => {
                this.sections[oldIndex]?.unload?.()
                this.setStyles(this.#styles)
                this.dispatchEvent(new CustomEvent('load', { detail }))
            }
            const releaseScroll = this.#holdNativeScroll()
            try {
                const prefetched = this.#sectionPrefetch.take(index)
                const src = (prefetched && await prefetched.catch(() => null))
                    || await this.sections[index].load()
                await this.#display({ index, src, anchor, onLoad, select, hold })
            } finally {
                releaseScroll()
            }
        }
    }
    async goTo(target) {
        if (this.#locked) return
        const resolved = await target
        if (this.#canGoToIndex(resolved.index)) return this.#goTo(resolved)
    }
    #scrollPrev(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            if (this.start > 0) return this.#scrollTo(
                Math.max(0, this.start - (distance ?? this.size)), null, true)
            return true
        }
        if (this.atStart) return
        const page = this.page - 1
        // LANTERN: don't turn onto the blank edge page; the previous chapter
        // loads under the page in view instead (`#holdOutgoingView`).
        if (page <= 0 && this.#canHoldAcrossSections(-1)) return true
        return this.#scrollToPage(page, 'page', true).then(() => page <= 0)
    }
    #scrollNext(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            if (this.viewSize - this.end > 2) return this.#scrollTo(
                Math.min(this.viewSize, distance ? this.start + distance : this.end), null, true)
            return true
        }
        if (this.atEnd) return
        const page = this.page + 1
        const pages = this.pages
        if (page >= pages - 1 && this.#canHoldAcrossSections(1)) return true
        return this.#scrollToPage(page, 'page', true).then(() => page >= pages - 1)
    }
    get atStart() {
        return this.#adjacentIndex(-1) == null && this.page <= 1
    }
    get atEnd() {
        return this.#adjacentIndex(1) == null && this.page >= this.pages - 2
    }
    #adjacentIndex(dir) {
        for (let index = this.#index + dir; this.#canGoToIndex(index); index += dir)
            if (this.sections[index]?.linear !== 'no') return index
    }
    async #turnPage(dir, distance) {
        return this.#turnQueue.run(async () => {
            this.#locked = true
            this.#finishRequested = false
            try {
                const prev = dir === -1
                const shouldGo = await (prev
                    ? this.#scrollPrev(distance) : this.#scrollNext(distance))
                if (shouldGo) await this.#goTo({
                    index: this.#adjacentIndex(dir),
                    anchor: prev ? () => 1 : () => 0,
                    hold: this.#canHoldAcrossSections(dir) ? dir : 0,
                })
                // LANTERN: only wait after a chapter-boundary load, not on every
                // non-animated turn — cover/book/vertical/fade run inside
                // `document.startViewTransition`'s update callback, where an
                // unconditional 100ms sleep froze the screen for ~6 frames per turn.
                if (shouldGo && !this.#finishRequested) await wait(100)
            } finally {
                this.#locked = false
                // A finish request ends with its turn: a later drag snap-back
                // or pinch settle animates as usual.
                this.#finishRequested = false
            }
        })
    }
    // LANTERN: lands the turn in flight on its target page now, and lets the
    // rest of that turn (say, a chapter still loading) run without animating,
    // so a quick next press starts at once (`page-turn-dispatcher.ts`).
    finishTurn() {
        if (!this.#locked) return
        this.#finishRequested = true
        this.#settleScrollAnim?.()
    }
    prev(distance) {
        return this.#turnPage(-1, distance)
    }
    next(distance) {
        return this.#turnPage(1, distance)
    }
    prevSection() {
        return this.goTo({ index: this.#adjacentIndex(-1) })
    }
    nextSection() {
        return this.goTo({ index: this.#adjacentIndex(1) })
    }
    firstSection() {
        const index = this.sections.findIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    lastSection() {
        let index = this.sections.length - 1
        while (index >= 0 && this.sections[index].linear === 'no') index--
        return this.goTo({ index })
    }
    getContents() {
        if (this.#view) return [{
            index: this.#index,
            overlayer: this.#view.overlayer,
            doc: this.#view.document,
        }]
        return []
    }
    setStyles(styles) {
        this.#styles = styles
        const $$styles = this.#styleMap.get(this.#view?.document)
        if (!$$styles) return
        const [$beforeStyle, $style] = $$styles
        if (Array.isArray(styles)) {
            const [beforeStyle, style] = styles
            $beforeStyle.textContent = beforeStyle
            $style.textContent = style
        } else $style.textContent = styles

        // NOTE: needs `requestAnimationFrame` in Chromium
        requestAnimationFrame(() => {
            if (!this.#view?.document) return
            const bg = getBackground(this.#view.document)
            this.#background.style.background = bg
            this.#coverClip.style.background = bg
            this.#refreshCurlPalette(bg)
            this.#coverDirty = true
            this.#scheduleCoverSync()
        })

        // needed because the resize observer doesn't work in Firefox
        this.#view?.document?.fonts?.ready?.then(() => this.#view.expand())
    }
    focusView() {
        this.#view.document.defaultView.focus()
    }
    destroy() {
        clearTimeout(this.#resizeTimeout)
        this.#resizeTimeout = 0
        this.#lastRenderedWrapSize = null
        this.#settleScrollAnim?.()
        this.#flushPendingAfterScroll()
        this.#clearDragTransform()
        this.#teardownSnapTrack()
        this.removeAttribute('data-scroll-snap-active')
        this.removeAttribute('data-scroll-snap-selecting')
        this.#teardownCoverMirror()
        this.#touchMoveDocs.clear()
        if (this.#onWindowBlur) globalThis.removeEventListener?.('blur', this.#onWindowBlur)
        if (this.#onVisibilityChange) document.removeEventListener('visibilitychange', this.#onVisibilityChange)
        if (this.#onPointerCancelBound) this.removeEventListener('pointercancel', this.#onPointerCancelBound)
        if (this.#onPinchGestureBound) {
            this.removeEventListener('gesturestart', this.#onPinchGestureBound)
            this.removeEventListener('gesturechange', this.#onPinchGestureBound)
        }
        this.#observer.disconnect()
        this.#view?.destroy()
        this.#view = null
        this.#heldView?.remove()
        this.#heldView = null
        this.#sectionPrefetch.clear()
        this.sections[this.#index]?.unload?.()
        this.#mediaQuery.removeEventListener('change', this.#mediaQueryListener)
    }
}

customElements.define('foliate-paginator', Paginator)
