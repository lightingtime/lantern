const createSVGElement = tag =>
    document.createElementNS('http://www.w3.org/2000/svg', tag)

const fontMetrics = new WeakMap()
const scratchRanges = new WeakMap()

const WEAVE_SELECTOR = '[data-weave]'
const WEAVE_HIDDEN_SELECTOR = '[data-weave-hidden]'
const WEAVE_EN_SELECTOR = '[data-weave-en]'
const TRANSLATION_LINE_SELECTOR = '[data-sentence-gloss]'

const isVisibleRect = rect => Boolean(rect && rect.width > 0 && rect.height > 0)

const elementOf = node => (node?.nodeType === 1 ? node : node?.parentElement) ?? null

const nodeLengthOf = node => {
    if (!node) return 0
    if (node.nodeType === 3 || node.nodeType === 4) return node.nodeValue?.length ?? 0
    return node.childNodes?.length ?? 0
}

const isAtEndOf = (container, offset, el) => {
    if (!el || !container) return false
    if (container === el) return offset >= nodeLengthOf(el)
    if (!el.contains?.(container)) return false
    if (offset < nodeLengthOf(container)) return false
    for (let cur = container; cur && cur !== el; cur = cur.parentNode) {
        for (let sib = cur.nextSibling; sib; sib = sib.nextSibling) {
            if (sib.nodeType === 3 || sib.nodeType === 4) {
                if ((sib.nodeValue?.length ?? 0) > 0) return false
            } else if (sib.nodeType === 1) {
                if ((sib.textContent?.length ?? 0) > 0) return false
            }
        }
    }
    return true
}

const isAtStartOf = (container, offset, el) => {
    if (!el || !container) return false
    if (container === el) return offset === 0
    if (!el.contains?.(container)) return false
    if (offset > 0) return false
    for (let cur = container; cur && cur !== el; cur = cur.parentNode) {
        for (let sib = cur.previousSibling; sib; sib = sib.previousSibling) {
            if (sib.nodeType === 3 || sib.nodeType === 4) {
                if ((sib.nodeValue?.length ?? 0) > 0) return false
            } else if (sib.nodeType === 1) {
                if ((sib.textContent?.length ?? 0) > 0) return false
            }
        }
    }
    return true
}

const rangeIntersects = (range, node) => {
    if (!range || !node) return false
    if (typeof range.intersectsNode === 'function') {
        try { return range.intersectsNode(node) } catch {}
    }
    const startEl = elementOf(range.startContainer)
    const endEl = elementOf(range.endContainer)
    return Boolean(node.contains?.(startEl) || node.contains?.(endEl))
}

const rangeCoversHidden = (range, hidden) => {
    if (range.collapsed) return false
    if (!rangeIntersects(range, hidden)) return false
    if (isAtEndOf(range.startContainer, range.startOffset, hidden)) return false
    if (isAtStartOf(range.endContainer, range.endOffset, hidden)) return false
    return true
}

const weaveEnForHidden = hidden =>
    hidden?.closest?.(WEAVE_SELECTOR)?.querySelector?.(WEAVE_EN_SELECTOR) ?? null

// LANTERN: dual-track weave keeps the CFI-addressed Chinese inside a zero-size
// `[data-weave-hidden]` span and renders visible English in a sibling
// `[data-weave-en]`. Redirect any portion of `range` covering
// `[data-weave-hidden]` to its sibling `[data-weave-en]` rects, while avoiding
// duplicates when `range` already spans over `[data-weave-en]`.
export const visibleRects = range => {
    if (!range || range.collapsed) return range?.getClientRects?.() ?? []
    const common = elementOf(range.commonAncestorContainer)
    const insideHidden = common?.closest?.(WEAVE_HIDDEN_SELECTOR)
    if (insideHidden) {
        if (!rangeCoversHidden(range, insideHidden)) return []
        const en = weaveEnForHidden(insideHidden)
        if (en) {
            const enRects = Array.from(en.getClientRects()).filter(isVisibleRect)
            if (enRects.length > 0) return enRects
        }
        return Array.from(range.getClientRects()).filter(isVisibleRect)
    }

    const hiddens = common?.querySelectorAll?.(WEAVE_HIDDEN_SELECTOR)
    if (!hiddens || hiddens.length === 0)
        return textRectsAroundTranslations(range, common) ?? range.getClientRects()

    // `epubcfi.partsToNode` uses `sum + length >= offset`, so a CFI starting
    // right after a weave wrapper can land at the very end of
    // `[data-weave-hidden]`. Advance the measured start past the outer
    // `[data-weave]` so the sibling `[data-weave-en]` is not falsely painted.
    let measureRange = range
    const startHidden = elementOf(range.startContainer)?.closest?.(WEAVE_HIDDEN_SELECTOR)
    if (startHidden && !rangeCoversHidden(range, startHidden)) {
        const startOuter = startHidden.closest?.(WEAVE_SELECTOR)
        const doc = startOuter?.ownerDocument
        if (startOuter && doc?.createRange) {
            let scratch = scratchRanges.get(doc)
            if (!scratch) {
                scratch = doc.createRange()
                scratchRanges.set(doc, scratch)
            }
            try {
                scratch.setStartAfter(startOuter)
                scratch.setEnd(range.endContainer, range.endOffset)
                measureRange = scratch
            } catch {}
        }
    }

    const base = Array.from(measureRange.getClientRects()).filter(isVisibleRect)
    const before = []
    const after = []
    for (const hidden of hiddens) {
        if (!rangeCoversHidden(measureRange, hidden)) continue
        const en = weaveEnForHidden(hidden)
        if (!en) continue
        if (rangeIntersects(measureRange, en)) continue
        const enRects = Array.from(en.getClientRects()).filter(isVisibleRect)
        if (enRects.length === 0) continue
        if (hidden.contains?.(measureRange.startContainer) && !hidden.contains?.(measureRange.endContainer)) {
            before.push(...enRects)
        } else {
            after.push(...enRects)
        }
    }
    if (before.length === 0 && after.length === 0) return base
    return [...before, ...base, ...after]
}

// LANTERN: a translation line is an empty block set inside the sentence it
// translates. A range over that place also reports the block's own box, as wide
// as the column, and a paragraph wholly inside the range reports one box with
// the translation in it. Where the range covers such a line, measure the book's
// text instead: that is what the reader marked. Null when it covers none.
const textRectsAroundTranslations = (range, common) => {
    const lines = common?.querySelectorAll?.(TRANSLATION_LINE_SELECTOR)
    if (!lines?.length || !Array.from(lines).some(line => rangeIntersects(range, line)))
        return null
    const doc = common.ownerDocument
    const walker = doc.createTreeWalker(common, 4 /* NodeFilter.SHOW_TEXT */)
    const part = doc.createRange()
    const rects = []
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!rangeIntersects(range, node)) continue
        const start = node === range.startContainer ? range.startOffset : 0
        const end = node === range.endContainer ? range.endOffset : node.data.length
        if (start >= end) continue
        part.setStart(node, start)
        part.setEnd(node, end)
        rects.push(...Array.from(part.getClientRects()).filter(isVisibleRect))
    }
    return rects
}

const fontBoxHeight = range => {
    const node = range?.startContainer
    const raw = node?.nodeType === 1 ? node : node?.parentElement
    const hidden = raw?.closest?.(WEAVE_HIDDEN_SELECTOR)
    const element = hidden
        ? (weaveEnForHidden(hidden) ?? hidden.closest?.(WEAVE_SELECTOR) ?? raw)
        : raw
    const doc = element?.ownerDocument
    const view = doc?.defaultView
    if (!view) return null
    const style = view.getComputedStyle(element)
    const size = Number.parseFloat(style.fontSize)
    if (!Number.isFinite(size) || size <= 0) return null
    const font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`
    let metrics = fontMetrics.get(doc)
    if (!metrics) {
        metrics = { context: doc.createElement('canvas').getContext('2d'), heights: new Map() }
        fontMetrics.set(doc, metrics)
    }
    if (!metrics.heights.has(font)) {
        let height = 0
        if (metrics.context) {
            try {
                metrics.context.font = font
                const measured = metrics.context.measureText('Hxbdfgjpqy')
                height = (measured.fontBoundingBoxAscent ?? 0)
                    + (measured.fontBoundingBoxDescent ?? 0)
            } catch {}
        }
        metrics.heights.set(font, height > 0 ? height : size * 1.2)
    }
    return metrics.heights.get(font)
}

export class Overlayer {
    #svg = createSVGElement('svg')
    #map = new Map()
    constructor() {
        Object.assign(this.#svg.style, {
            position: 'absolute', top: '0', left: '0',
            width: '100%', height: '100%',
            pointerEvents: 'none',
        })
    }
    get element() {
        return this.#svg
    }
    // LANTERN: `reanchor` resolves the annotation's range again from its CFI;
    // see `repair` below.
    add(key, range, draw, options, reanchor) {
        if (this.#map.has(key)) this.remove(key)
        if (typeof range === 'function') range = range(this.#svg.getRootNode())
        const rects = visibleRects(range)
        const element = draw(rects, options)
        this.#svg.append(element)
        this.#map.set(key, { range, draw, options, element, rects, reanchor, text: range.toString() })
        if (!options?.search) this.redrawSearch()
    }
    // LANTERN: a layer that wraps words (word marks, glosses) moves text nodes
    // into its wrappers, and a live Range whose boundary sat in a moved node
    // collapses onto the wrapper's edge: the annotation then draws nothing.
    // Wrapping never changes the text, so a range whose text changed is one
    // that was damaged; only those are resolved again. Then everything is
    // drawn again, because a gloss that came or went moves the lines around
    // it. Reads layout: call once, after every write of the paint.
    repair() {
        let repaired = 0
        for (const obj of this.#map.values()) {
            if (!obj.reanchor || obj.range.toString() === obj.text) continue
            let range
            try { range = obj.reanchor() } catch { continue }
            if (!range) continue
            obj.range = range
            obj.text = range.toString()
            repaired++
        }
        this.redraw()
        return repaired
    }
    remove(key) {
        if (!this.#map.has(key)) return
        this.#svg.removeChild(this.#map.get(key).element)
        const search = this.#map.get(key).options?.search
        this.#map.delete(key)
        if (!search) this.redrawSearch()
    }
    // LANTERN: every range is measured before anything is drawn. Measuring
    // between two appends made each read lay the page out again (one layout
    // per annotation); now a redraw costs at most one.
    #redrawWhere(test) {
        const objs = [...this.#map.values()].filter(test)
        const rects = objs.map(obj => visibleRects(obj.range))
        objs.forEach((obj, i) => {
            const el = obj.draw(rects[i], obj.options)
            this.#svg.replaceChild(el, obj.element)
            obj.element = el
            obj.rects = rects[i]
        })
    }
    redraw() {
        this.#redrawWhere(obj => !obj.options?.search)
        this.redrawSearch()
    }
    redrawSearch() {
        this.#redrawWhere(obj => obj.options?.search)
    }
    overlaps(rects, include) {
        for (const [key, obj] of this.#map) {
            if (!include(key, obj)) continue
            for (const a of rects) for (const b of obj.rects)
                if (a.left < b.right && a.right > b.left
                && a.top < b.bottom && a.bottom > b.top) return true
        }
        return false
    }
    hitTest({ x, y }, include = () => true) {
        const arr = Array.from(this.#map.entries())
        // loop in reverse to hit more recently added items first
        for (let i = arr.length - 1; i >= 0; i--) {
            const [key, obj] = arr[i]
            if (!include(key, obj)) continue
            for (const { left, top, right, bottom } of obj.rects)
                if (top <= y && left <= x && bottom > y && right > x)
                    return [key, obj.range]
        }
        return []
    }
    static underline(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 2, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', right - strokeWidth)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        else for (const { left, bottom, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', bottom - strokeWidth)
            el.setAttribute('height', strokeWidth)
            el.setAttribute('width', width)
            g.append(el)
        }
        return g
    }
    static strikethrough(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 2, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, left, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', (right + left) / 2)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        else for (const { left, top, bottom, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', (top + bottom) / 2)
            el.setAttribute('height', strokeWidth)
            el.setAttribute('width', width)
            g.append(el)
        }
        return g
    }
    static squiggly(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 2, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        const block = strokeWidth * 1.5
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr')
            for (const { right, top, height } of rects) {
                const el = createSVGElement('path')
                const n = Math.round(height / block / 1.5)
                const inline = height / n
                const ls = Array.from({ length: n },
                    (_, i) => `l${i % 2 ? -block : block} ${inline}`).join('')
                el.setAttribute('d', `M${right} ${top}${ls}`)
                g.append(el)
            }
        else for (const { left, bottom, width } of rects) {
            const el = createSVGElement('path')
            const n = Math.round(width / block / 1.5)
            const inline = width / n
            const ls = Array.from({ length: n },
                (_, i) => `l${inline} ${i % 2 ? block : -block}`).join('')
            el.setAttribute('d', `M${left} ${bottom}${ls}`)
            g.append(el)
        }
        return g
    }
    static highlight(rects, options = {}) {
        const { color = 'red' } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        g.style.opacity = 'var(--overlayer-highlight-opacity, .3)'
        g.style.mixBlendMode = 'var(--overlayer-highlight-blend-mode, normal)'
        for (const { left, top, height, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', top)
            el.setAttribute('height', height)
            el.setAttribute('width', width)
            g.append(el)
        }
        return g
    }
    static search(rects, { color = '#8b5cf6', active = false,
        overlap = false, range } = {}) {
        const g = createSVGElement('g')
        const boxHeight = fontBoxHeight(range)
        for (const { left, top, height, width } of rects) {
            if (width <= 0 || height <= 0) continue
            const inset = boxHeight ? Math.max(0, (height - boxHeight) / 2) : 0
            const rect = createSVGElement('rect')
            rect.setAttribute('x', left)
            rect.setAttribute('y', top + inset)
            rect.setAttribute('height', height - inset * 2)
            rect.setAttribute('width', width)
            rect.setAttribute('rx', 3)
            rect.setAttribute('fill', overlap ? 'none' : color)
            rect.setAttribute('fill-opacity', active ? '.23' : '.12')
            if (active || overlap) {
                rect.setAttribute('stroke', color)
                rect.setAttribute('stroke-opacity', active ? '.76' : '.52')
                rect.setAttribute('stroke-width', '1')
            }
            g.append(rect)
        }
        return g
    }
    static outline(rects, options = {}) {
        const { color = 'red', width: strokeWidth = 3, radius = 3 } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        for (const { left, top, height, width } of rects) {
            const el = createSVGElement('rect')
            el.setAttribute('x', left)
            el.setAttribute('y', top)
            el.setAttribute('height', height)
            el.setAttribute('width', width)
            el.setAttribute('rx', radius)
            g.append(el)
        }
        return g
    }
    // make an exact copy of an image in the overlay
    // one can then apply filters to the entire element, without affecting them;
    // it's a bit silly and probably better to just invert images twice
    // (though the color will be off in that case if you do heu-rotate)
    static copyImage([rect], options = {}) {
        const { src } = options
        const image = createSVGElement('image')
        const { left, top, height, width } = rect
        image.setAttribute('href', src)
        image.setAttribute('x', left)
        image.setAttribute('y', top)
        image.setAttribute('height', height)
        image.setAttribute('width', width)
        return image
    }
}
