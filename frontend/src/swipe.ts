// Horizontal swiping between items, shared by Coverflow and section pages, with the browser's
// own scrolling: a touchpad, a touchscreen and their glides move the items as any scrolled list
// does in that browser, and the items settle on the one the scroll snaps to.

export type SwipeOptions = {
  /** How many items there are; swiping needs two. */
  count: () => number;
  /** The current item. */
  index: () => number;
  /** Pixels of scroll that move the items by one. */
  unit: () => number;
  /** Shows the items at a position between two (or past the ends); undefined is at rest. */
  show: (position: number | undefined) => void;
  /** A gesture settles on `index`, which becomes current as the items move there. */
  choose: (index: number) => void;
};
/** Quiet time after the last scroll, in ms, before a scroll that has snapped is at rest. */
const scrollQuiet = 120;
/**
 * Swiping between items with the browser's own scrolling, as Coverflow and a section's pages
 * do: `element` scrolls sideways over a rail of one `unit` per item and snaps to each, so a
 * touchpad, a touchscreen and their glides move the items exactly as any scrolled list in that
 * browser, at its pace and with its own rubber band past the ends; a mouse drag is left to the
 * content. Coverflow's items show in `view`, which stays in place (`position: sticky`), laid out
 * by `show` at the position the scroll gives; pages lie on a `rail` of the caller's, one `unit`
 * apart, and move with it, a page per gesture (`paging`). Once the scroll has snapped and come
 * to rest, the item there becomes current (`choose`), so what it loads waits until the items
 * stand still. Keys and buttons `jump` the scroll there at once while the items animate, or
 * `slide` it there as the browser scrolls. A swipe region nested in another keeps its gestures
 * (`overscroll-behavior`).
 */
export class ScrollSwipe {
  /** Where the items show while the viewer scrolls them; undefined at rest. */
  position: number | undefined;
  /** The element the items go in, without a rail of the caller's. */
  readonly view: HTMLElement | undefined;
  private rail: HTMLElement;
  private snaps: HTMLElement[] = [];
  private unit = 0;
  private count = 0;
  private width = 0;
  /** The scroll the swipe set itself, which is no gesture. */
  private expected = 0;
  private quiet = 0;
  /** When the viewer's scroll last moved. */
  private moved = 0;
  constructor(
    private element: HTMLElement,
    private options: SwipeOptions,
    private layout: { rail?: HTMLElement; paging?: boolean } = {},
  ) {
    element.classList.add('swipe-scroller');
    element.classList.toggle('swipe-paging', !!layout.paging);
    if (layout.rail) this.rail = layout.rail;
    else {
      this.rail = document.createElement('div');
      this.rail.className = 'swipe-rail';
      this.view = document.createElement('div');
      this.view.className = 'swipe-view';
      this.rail.append(this.view);
      element.append(this.rail);
    }
    element.addEventListener('scroll', this.scroll, { passive: true });
    element.addEventListener('scrollend', this.settle);
    element.addEventListener('pointermove', this.mouse, { passive: true });
  }
  /** Whether the viewer's scroll moves the items. */
  get active() {
    return this.position !== undefined;
  }
  /**
   * Sizes the rail for the items and scrolls to the current one, unless the viewer is
   * scrolling; call it when the count, the unit or the element's size may have changed.
   */
  sync() {
    if (this.active) return;
    const count = Math.max(1, this.options.count()),
      unit = Math.max(1, this.options.unit()),
      width = this.element.clientWidth;
    if (count !== this.count || unit !== this.unit || width !== this.width) {
      this.count = count;
      this.unit = unit;
      this.width = width;
      this.rail.style.width = (count - 1) * unit + width + 'px';
      if (this.view) this.view.style.width = width + 'px';
      while (this.snaps.length > count) this.snaps.pop()!.remove();
      while (this.snaps.length < count) {
        const snap = document.createElement('div');
        snap.className = 'swipe-snap';
        this.rail.append(snap);
        this.snaps.push(snap);
      }
      this.snaps.forEach((snap, index) => (snap.style.left = index * unit + 'px'));
    }
    this.jump(this.options.index());
  }
  /**
   * Scrolls to `index` as the browser scrolls smoothly; it becomes current once there. Under
   * reduced motion it becomes current at once.
   */
  slide(index: number) {
    index = Math.max(0, Math.min(this.count - 1, index));
    if (index === this.options.index() && !this.active) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      if (index !== this.options.index()) this.options.choose(index);
      this.jump(index);
      this.options.show(undefined);
      return;
    }
    this.element.scrollTo({ left: index * this.unit, behavior: 'smooth' });
  }
  /** Scrolls to `index` at once, ending any scroll of the viewer's there. */
  jump(index: number) {
    clearTimeout(this.quiet);
    this.position = undefined;
    this.element.classList.remove('swiping');
    this.expected = Math.round(Math.max(0, Math.min(this.count - 1, index)) * this.unit);
    if (Math.abs(this.element.scrollLeft - this.expected) >= 1)
      this.element.scrollLeft = this.expected;
  }
  destroy() {
    clearTimeout(this.quiet);
    const element = this.element;
    element.removeEventListener('scroll', this.scroll);
    element.removeEventListener('scrollend', this.settle);
    element.removeEventListener('pointermove', this.mouse);
    element.classList.remove('swipe-scroller', 'swipe-paging', 'swiping', 'swipe-gesture');
    if (this.layout.rail) {
      for (const snap of this.snaps) snap.remove();
      this.rail.style.removeProperty('width');
    } else this.rail.remove();
  }
  private mouse = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && (event.movementX || event.movementY))
      this.element.classList.remove('swipe-gesture');
  };
  // The items follow the scroll; past the ends the browser's rubber band moves them as a whole.
  // A hidden element (its dialog closing, say) scrolls to its start: no gesture.
  private scroll = () => {
    const left = this.element.scrollLeft;
    if (!this.element.clientWidth || (!this.active && Math.abs(left - this.expected) < 1)) return;
    this.position = Math.max(0, Math.min(this.count - 1, left / this.unit));
    this.element.classList.add('swiping', 'swipe-gesture');
    this.options.show(this.position);
    this.moved = performance.now();
    clearTimeout(this.quiet);
    this.quiet = window.setTimeout(this.settle, scrollQuiet);
  };
  // At rest once snapped: fingers resting on the touchpad between two items keep it scrolling.
  private settle = () => {
    if (!this.active) return;
    const left = this.element.scrollLeft,
      index = Math.max(0, Math.min(this.count - 1, Math.round(left / this.unit)));
    clearTimeout(this.quiet);
    if (Math.abs(left - index * this.unit) >= 1) {
      // A scroll left between items a second after it last moved, as when the items' size
      // changed during it, goes to the nearest.
      if (performance.now() - this.moved > 1000)
        this.element.scrollTo({ left: index * this.unit, behavior: 'smooth' });
      this.quiet = window.setTimeout(this.settle, scrollQuiet);
      return;
    }
    this.position = undefined;
    this.expected = left;
    this.element.classList.remove('swiping');
    if (index !== this.options.index()) this.options.choose(index);
    this.options.show(undefined);
  };
}
