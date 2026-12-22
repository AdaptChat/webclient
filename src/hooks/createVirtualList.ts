import {batch, createEffect, createMemo, createSignal, onCleanup, untrack} from "solid-js";

interface VirtualListOptions<T extends { id: string }> {
  /**
   * The items of the list. Items are identified by their IDs.
   */
  items: () => T[]
  /**
   * The assumed height of an item before it is rendered for the first time.
   */
  estimateSize: (item: T) => number
  /**
   * Whether the end of the list should stay in view when the list grows while being scrolled to the end.
   */
  stickToEnd: () => boolean
  /**
   * Whether an item should stay rendered even when it is far out of view.
   */
  keepRendered?: (item: T) => boolean
  /**
   * Whether an item is a placeholder, whose position does not have to be kept.
   */
  isPlaceholder?: (item: T) => boolean
}

interface Layout {
  ids: string[]
  starts: number[]
  sizes: number[]
  indices: Map<string, number>
  placeholders: Set<string>
  total: number
  sticky: boolean
}

/**
 * What should stay in place when the sizes of items change, or when items are added or removed. This is either the end
 * of the list, or the first item in view that still exists. If none of them do, the distance to the end is kept.
 */
type Anchor = 'end' | { offsets: [id: string, offset: number][], fromEnd: number }

/**
 * Minimum distance to render beyond both edges of the viewport, in pixels.
 */
const OVERSCAN = 800
/**
 * Maximum distance from the end in which the list is considered to be scrolled to the end, in pixels.
 */
const END_TOLERANCE = 4

/**
 * Only renders the items of a list which are close to being visible. Items can have any height, and what is in view does
 * not move when items around it change.
 *
 * The list must be the first child of its scroll container, which should set `overflow-anchor: none`.
 */
export default function createVirtualList<T extends { id: string }>(options: VirtualListOptions<T>) {
  const measured = new Map<string, number>()
  const elements = new WeakMap<Element, string>()
  const unmeasured = new Set<HTMLElement>()

  const [scroller, setScroller] = createSignal<HTMLElement>()
  const [scrollTop, setScrollTop] = createSignal(0)
  const [viewport, setViewport] = createSignal(0)
  const [revision, setRevision] = createSignal(0)

  let anchor: Anchor = 'end'
  let lastTop = 0

  const distanceToEnd = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop

  const locateAnchor = (el: HTMLElement, layout: Layout): Anchor => {
    if (layout.sticky && distanceToEnd(el) <= END_TOLERANCE) return 'end'

    const top = el.scrollTop
    const bottom = top + el.clientHeight
    const offsets: [string, number][] = []
    let partial: [string, number] | undefined
    for (let i = firstEndingAfter(layout, top); i < layout.ids.length && layout.starts[i] < bottom; i++) {
      if (layout.placeholders.has(layout.ids[i])) continue
      const entry: [string, number] = [layout.ids[i], layout.starts[i] - top]
      if (entry[1] < 0) partial = entry
      else offsets.push(entry)
    }
    if (partial) offsets.push(partial)
    return { offsets, fromEnd: layout.total - top }
  }

  /** Updates the anchor if the user has scrolled since it was last updated. */
  const syncAnchor = (layout: Layout) => {
    const el = untrack(scroller)
    if (!el || Math.abs(el.scrollTop - lastTop) < 1) return
    lastTop = el.scrollTop
    anchor = locateAnchor(el, layout)
  }

  const layout = createMemo<Layout>((prev) => {
    revision()
    const items = options.items()
    // The DOM has not been updated at this point, thus it still corresponds to the previous layout
    if (prev?.ids.length) syncAnchor(prev)
    if (!items.length) {
      measured.clear()
      anchor = 'end'
    }

    const next: Layout = {
      ids: [],
      starts: [],
      sizes: [],
      indices: new Map(),
      placeholders: new Set(),
      total: 0,
      sticky: untrack(options.stickToEnd),
    }
    items.forEach((item, i) => {
      const size = measured.get(item.id) ?? options.estimateSize(item)
      next.ids.push(item.id)
      next.indices.set(item.id, i)
      if (options.isPlaceholder?.(item)) next.placeholders.add(item.id)
      next.starts.push(next.total)
      next.sizes.push(size)
      next.total += size
    })
    return next
  })

  const range = createMemo(() => {
    const current = layout()
    const overscan = Math.max(OVERSCAN, viewport())
    const start = firstEndingAfter(current, scrollTop() - overscan)
    let end = start
    while (end < current.ids.length && current.starts[end] < scrollTop() + viewport() + overscan) end++
    return [start, end] as const
  }, undefined, { equals: (a, b) => a[0] === b[0] && a[1] === b[1] })

  const visible = createMemo(() => {
    const [start, end] = range()
    return options.items().filter((item, i) => (i >= start && i < end) || options.keepRendered?.(item))
  })

  const scrollTo = (top: number) => {
    const el = untrack(scroller)
    if (!el) return
    if (Math.abs(el.scrollTop - top) >= 1) el.scrollTop = top
    lastTop = el.scrollTop
    setScrollTop(lastTop)
  }

  const restoreAnchor = () => {
    const el = untrack(scroller)
    if (!el) return
    if (anchor === 'end') return scrollTo(el.scrollHeight - el.clientHeight)

    const current = untrack(layout)
    const found = anchor.offsets.find(([id]) => current.indices.has(id))
    scrollTo(found
      ? current.starts[current.indices.get(found[0])!] - found[1]
      : current.total - anchor.fromEnd)
    anchor = locateAnchor(el, current)
  }

  const updateSize = (el: Element, size: number) => {
    const id = elements.get(el)
    if (id == null || !el.isConnected || !size || Math.abs((measured.get(id) ?? 0) - size) < 0.1) return false
    measured.set(id, size)
    return true
  }

  // Runs after the DOM was updated, but before it is painted
  createEffect(() => {
    layout()
    visible()
    restoreAnchor()

    let changed = false
    for (const el of unmeasured) {
      if (!el.isConnected) continue
      unmeasured.delete(el)
      if (updateSize(el, el.getBoundingClientRect().height)) changed = true
      // Observing elements while the observer is running causes errors
      requestAnimationFrame(() => el.isConnected && observer.observe(el))
    }
    if (changed) setRevision(prev => prev + 1)
  })

  const observer = new ResizeObserver((entries) => batch(() => {
    let changed = false
    for (const { target, borderBoxSize, contentRect } of entries) {
      if (target === untrack(scroller)) {
        setViewport(target.clientHeight)
        restoreAnchor()
        continue
      }
      if (updateSize(target, borderBoxSize?.[0]?.blockSize ?? contentRect.height)) changed = true
    }
    if (changed) setRevision(prev => prev + 1)
  }))
  onCleanup(() => observer.disconnect())

  return {
    visible,
    totalSize: () => layout().total,
    startOf: (id: string) => {
      const current = layout()
      return current.starts[current.indices.get(id)!] ?? 0
    },
    /** Ref for the scroll container. */
    scrollerRef(el: HTMLElement) {
      setScroller(el)
      const onScroll = () => {
        syncAnchor(untrack(layout))
        setScrollTop(el.scrollTop)
      }
      el.addEventListener('scroll', onScroll, { passive: true })
      observer.observe(el)
    },
    /** Ref for the element of an item. */
    itemRef(el: HTMLElement, id: string) {
      elements.set(el, id)
      unmeasured.add(el)
      onCleanup(() => {
        unmeasured.delete(el)
        observer.unobserve(el)
      })
    },
    /** Scrolls to the end, and stays there until the user scrolls away. */
    scrollToEnd() {
      anchor = 'end'
      restoreAnchor()
    },
    /** Scrolls such that the given item is at the top of the viewport. */
    scrollToItem(id: string) {
      if (!untrack(layout).indices.has(id)) return
      anchor = { offsets: [[id, 0]], fromEnd: 0 }
      restoreAnchor()
    },
    /** Scrolls by the given distance. */
    scrollBy(distance: number) {
      const el = untrack(scroller)
      if (!el) return
      el.scrollTop += distance
      syncAnchor(untrack(layout))
      setScrollTop(el.scrollTop)
    },
  }
}

/** Finds the index of the first item which ends after the given position. */
function firstEndingAfter({ starts, sizes }: Layout, position: number): number {
  let lo = 0, hi = starts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] + sizes[mid] > position) hi = mid
    else lo = mid + 1
  }
  return lo
}
