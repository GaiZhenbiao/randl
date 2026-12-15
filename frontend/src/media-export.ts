import type { MediaTime } from './extensions/host';

// A video item as its panel shows it, with what extensions draw over and beside it, composed
// into a new video frame by frame (docs/guides/workspace.md). The panel lays the item out in a
// frame of its own at the size it shows it, with an image in place of the player, and gives its
// extensions a larger pixel ratio. The file is decoded in order; each frame is shown in the
// image and reported to the extensions, which draw it. The frame's canvases and images are then
// drawn straight into the composed picture at their boxes, and its other elements are copied
// with their computed styles and the fonts they use into images through an SVG `foreignObject`:
// one image for the elements between two drawn canvases or images in document order, copied
// again only when what it shows changed. The pictures are encoded to H.264 in MP4 (VP9 in WebM
// where the browser cannot encode H.264) at the file's own frame times. Pseudo-elements, CSS
// animations and the file's audio are left out.

/** What the exporter needs of the item's extension site. */
export type ExportSite = {
  time(media: MediaTime): void;
  setPicture(width: number, height: number, fit?: 'contain' | 'cover'): void;
  setPixelRatio(ratio: number | undefined): void;
  settle(signal?: AbortSignal): Promise<void>;
  /** The video's pixels per CSS pixel of the picture shown. */
  nativeScale(): number;
};
export type ExportOptions = {
  /** The frame laid out at the size it is composed at; its elements are copied. */
  frame: HTMLElement;
  /** The image in the frame's content box that shows each frame; the site's media. */
  image: HTMLImageElement;
  /** The video file's URL. */
  source: string;
  site: ExportSite;
  /** How the picture fits its box. */
  fit: 'contain' | 'cover';
  /** The colour behind the frame. */
  background: string;
  signal: AbortSignal;
  progress(done: number, total: number): void;
};
export type ExportResult = { blob: Blob; extension: string };

/** The largest composed picture: 4K UHD's pixel count, and its long side. */
const maxPixels = 3840 * 2160,
  maxSide = 3840,
  /** The smallest composed picture's height. */
  minHeight = 720;

const aborted = (signal: AbortSignal) => {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
};

/**
 * The scale of the composed picture over the frame's CSS pixels: at least the display's own and
 * two, enough for a picture 720 pixels tall and for the video's native pixels; 4K UHD bounds
 * all of these, scaling a larger frame down.
 */
export function exportScale(frame: { width: number; height: number }, native: number, display = 1) {
  // In quarters, so the extensions' canvases map onto whole pixels more often.
  const wanted = Math.ceil(
      4 * Math.max(2, display, minHeight / frame.height, Number.isFinite(native) ? native : 1),
    ),
    limit = Math.floor(
      4 *
        Math.min(
          maxSide / Math.max(frame.width, frame.height),
          Math.sqrt(maxPixels / (frame.width * frame.height)),
        ),
    );
  return Math.max(1, Math.min(wanted, limit)) / 4;
}

// Computed styles are written out where they differ from the element's default or from its
// parent's, so inherited values hold in the copy. Custom properties, already resolved into the
// values, and interaction and motion are left out; visibility is set for each copied layer.
const skipped =
  /^(--|transition|animation|cursor|pointer-events|user-select|-webkit-user|caret|will-change|view-transition|content-visibility|contain-intrinsic|visibility$)/;
const xhtml = 'http://www.w3.org/1999/xhtml',
  svgNamespace = 'http://www.w3.org/2000/svg';
function defaults() {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
  document.body.append(frame);
  const doc = frame.contentDocument!;
  // In standards mode, as the copy's XHTML renders.
  doc.open();
  doc.write('<!doctype html><html><head></head><body></body></html>');
  doc.close();
  const known = new Map<string, Map<string, string>>();
  return {
    /** The default styles of an element, or of an element of `tag` (its HTML copy). */
    of(element: Element, tag?: string) {
      const namespace = tag ? xhtml : element.namespaceURI,
        name = tag || element.localName,
        key = namespace + ' ' + name;
      let values = known.get(key);
      if (!values) {
        const blank = doc.createElementNS(namespace, name);
        (namespace === svgNamespace && name !== 'svg'
          ? doc.body.appendChild(doc.createElementNS(svgNamespace, 'svg'))
          : doc.body
        ).append(blank);
        const style = frame.contentWindow!.getComputedStyle(blank);
        values = new Map();
        for (let index = 0; index < style.length; index++) {
          const name = style.item(index);
          values.set(name, style.getPropertyValue(name));
        }
        blank.remove();
        known.set(key, values);
      }
      return values;
    },
    remove: () => frame.remove(),
  };
}
type Defaults = ReturnType<typeof defaults>;

/** A canvas or image as a data URL; an image from another origin, unreadable, is left out. */
function rasterURL(source: HTMLCanvasElement | HTMLImageElement) {
  if (source instanceof HTMLCanvasElement)
    return source.width && source.height ? source.toDataURL() : '';
  const src = source.currentSrc || source.src;
  if (!src || src.startsWith('data:')) return src;
  if (!source.complete || !source.naturalWidth) return '';
  const canvas = document.createElement('canvas');
  canvas.width = source.naturalWidth;
  canvas.height = source.naturalHeight;
  try {
    canvas.getContext('2d')!.drawImage(source, 0, 0);
    return canvas.toDataURL();
  } catch {
    return '';
  }
}
/** A transparent image that holds the place of a canvas or image drawn straight. */
const placeholder =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
// Characters XML does not allow, which would make the copy unreadable.
const unwritable =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const escapeText = (text: string) =>
  text.replace(unwritable, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (text: string) => escapeText(text).replace(/"/g, '&quot;');

const px = (value: string) => parseFloat(value) || 0;
const none = (style: CSSStyleDeclaration, name: string, empty = 'none') =>
  (style.getPropertyValue(name) || empty) === empty;
const clear = (color: string) =>
  !color || color === 'transparent' || /[,/]\s*0(?:\.0*)?%?\s*\)$/.test(color);
const sides = ['top', 'right', 'bottom', 'left'];
const corners = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
const rounded = (style: CSSStyleDeclaration) =>
  corners.some((corner) =>
    (style.getPropertyValue(`border-${corner}-radius`) || '0px')
      .split(/\s+/)
      .some((value) => px(value) !== 0),
  );
/** Whether an element paints anything of its own, apart from its text. */
function paints(element: Element, style: CSSStyleDeclaration) {
  if (
    element.namespaceURI === xhtml &&
    /^(input|button|select|textarea|progress|meter|hr|iframe)$/.test(element.localName)
  )
    return true;
  if (!clear(style.backgroundColor) || !none(style, 'background-image')) return true;
  if (
    !none(style, 'box-shadow') ||
    (style.display.includes('list-item') && !none(style, 'list-style-type'))
  )
    return true;
  if (!none(style, 'outline-style') && px(style.outlineWidth) > 0 && !clear(style.outlineColor))
    return true;
  return sides.some(
    (side) =>
      px(style.getPropertyValue(`border-${side}-width`)) > 0 &&
      !/^(none|hidden)$/.test(style.getPropertyValue(`border-${side}-style`)) &&
      !clear(style.getPropertyValue(`border-${side}-color`)),
  );
}

type Box = { x: number; y: number; width: number; height: number };
type Length = { value: number; percent: boolean };
const length = (token: string): Length | null => {
  const match = /^(-?[\d.]+(?:e-?\d+)?)(%|px)?$/.exec(token);
  return match && (match[2] || parseFloat(match[1]) === 0)
    ? { value: parseFloat(match[1]), percent: match[2] === '%' }
    : null;
};
const resolve = (value: Length, of: number) =>
  value.percent ? (value.value / 100) * of : value.value;
/** `object-view-box` as its four insets; undefined for none, null where not understood. */
function viewInsets(value: string): Length[] | null | undefined {
  if (!value || value === 'none') return undefined;
  const match = /^inset\(([^)]*)\)$/.exec(value.trim());
  const tokens = match ? match[1].trim().split(/\s+/).map(length) : [];
  if (!tokens.length || tokens.length > 4 || tokens.some((token) => !token)) return null;
  const [top, right = top, bottom = top, left = right] = tokens as Length[];
  return [top, right, bottom, left];
}
const intersect = (a: Box | null, b: Box): Box => {
  if (!a) return b;
  const x = Math.max(a.x, b.x),
    y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
};
/** A border box less its borders, and for the content box its padding too. */
function inside(box: Box, style: CSSStyleDeclaration, content: boolean) {
  const edge = (side: string) =>
    px(style.getPropertyValue(`border-${side}-width`)) +
    (content ? px(style.getPropertyValue(`padding-${side}`)) : 0);
  const top = edge('top'),
    left = edge('left');
  return {
    x: box.x + left,
    y: box.y + top,
    width: Math.max(0, box.width - left - edge('right')),
    height: Math.max(0, box.height - top - edge('bottom')),
  };
}

/** A canvas or image drawn straight into the picture, with how its box shows it. */
type Raster = {
  source: HTMLCanvasElement | HTMLImageElement;
  /** Its content box in the frame's CSS pixels. */
  box: Box;
  /** What clipping ancestors leave of it. */
  clip: Box | null;
  fit: string;
  position: Length[];
  view: Length[] | undefined;
  smooth: boolean;
};
function drawRaster(pen: CanvasRenderingContext2D, raster: Raster, scale: number) {
  const { source, box } = raster;
  const natural =
    source instanceof HTMLCanvasElement
      ? [source.width, source.height]
      : [source.naturalWidth, source.naturalHeight];
  if (!natural[0] || !natural[1] || box.width <= 0 || box.height <= 0) return;
  let [sx, sy, sw, sh] = [0, 0, natural[0], natural[1]];
  if (raster.view) {
    const [top, right, bottom, left] = raster.view;
    sx = resolve(left, natural[0]);
    sy = resolve(top, natural[1]);
    sw = natural[0] - sx - resolve(right, natural[0]);
    sh = natural[1] - sy - resolve(bottom, natural[1]);
    if (sw <= 0 || sh <= 0) return;
  }
  let fit = raster.fit;
  if (fit === 'scale-down') fit = sw <= box.width && sh <= box.height ? 'none' : 'contain';
  let width = box.width,
    height = box.height;
  if (fit === 'contain' || fit === 'cover') {
    const factor = (fit === 'contain' ? Math.min : Math.max)(box.width / sw, box.height / sh);
    width = sw * factor;
    height = sh * factor;
  } else if (fit === 'none') {
    width = sw;
    height = sh;
  }
  const x = box.x + resolve(raster.position[0], box.width - width),
    y = box.y + resolve(raster.position[1], box.height - height);
  // The content box clips what overflows it, as does each clipping ancestor. A picture placed
  // wholly outside, as where an extension draws the picture in its place, is not drawn at all.
  const shown = raster.clip ? intersect(raster.clip, box) : box,
    placed = intersect(shown, { x, y, width, height });
  if (shown.width <= 0 || shown.height <= 0 || placed.width <= 0 || placed.height <= 0) return;
  pen.save();
  pen.beginPath();
  pen.rect(shown.x * scale, shown.y * scale, shown.width * scale, shown.height * scale);
  pen.clip();
  pen.imageSmoothingEnabled = raster.smooth;
  pen.imageSmoothingQuality = 'high';
  pen.drawImage(source, sx, sy, sw, sh, x * scale, y * scale, width * scale, height * scale);
  pen.restore();
}

/** An element as last copied: where it was, and what it was copied as. */
type Entry = {
  place: string;
  display: string;
  /** Whether it is positioned out of flow, so that nothing else's layout depends on it. */
  apart: boolean;
  visible: boolean;
  paints: boolean;
  /** Its inline style, escaped, without visibility. */
  style: string;
  /** Its SVG attributes, escaped. */
  attributes: string;
  /** Its computed values, which its children's are compared with. */
  values: Map<string, string>;
};
/** The elements between two drawn canvases or images in document order. */
type Band = { paints: boolean; signature: string[] };
type Copy = {
  parts: string[];
  /** Where each element's visibility goes in `parts`, with its band. */
  slots: { index: number; band: number; visible: boolean }[];
  bands: Band[];
  /** The canvases and images drawn after each band but the last. */
  rasters: Raster[];
  /** The parts of each element out of flow, and the bands of what it holds. */
  spans: { start: number; end: number; bands: Set<number> }[];
};

/**
 * Copies the frame's elements with their computed styles. An element's styles are read again
 * only where it moved or changed size or where it, a sibling or an ancestor's child list changed.
 */
class Copier {
  private entries = new WeakMap<Element, Entry>();
  private readable = new Map<string, boolean>();
  private observer = new MutationObserver((records) => this.forget(records));
  private origin = new DOMRect();
  private ratio = 1;
  constructor(
    private root: HTMLElement,
    private base: Defaults,
    /** The root's own placement in the copy. */
    private place: string,
  ) {
    this.observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeOldValue: true,
    });
  }
  disconnect() {
    this.observer.disconnect();
  }
  /**
   * Forgets the entries whose styles a change may have changed. New text changes no styles,
   * though it may move elements, which their boxes show; new children may change their parent's
   * and their siblings'; an attribute may change its element's, its descendants' and its later
   * siblings'.
   */
  private forget(records: MutationRecord[]) {
    const scopes = new Set<Element>(),
      own = new Set<Element>();
    for (const record of records) {
      const { type, target } = record;
      if (!(target instanceof Element)) continue;
      if (type === 'childList') {
        const text = (node: Node) => !(node instanceof Element);
        if ([...record.addedNodes].every(text) && [...record.removedNodes].every(text))
          own.add(target);
        else scopes.add(target);
      } else if (type === 'attributes') {
        const name = record.attributeName!,
          value = record.attributeNamespace
            ? target.getAttributeNS(record.attributeNamespace, name)
            : target.getAttribute(name);
        if (value === record.oldValue) continue;
        for (let at: Element | null = target; at; at = at.nextElementSibling) scopes.add(at);
      }
    }
    for (const element of own) this.entries.delete(element);
    for (const scope of scopes) {
      this.entries.delete(scope);
      for (const element of scope.querySelectorAll('*')) this.entries.delete(element);
    }
  }
  /** A box on the page in the frame's own CSS pixels, as the frame may show scaled. */
  private local(rect: DOMRect): Box {
    return {
      x: (rect.left - this.origin.left) / this.ratio,
      y: (rect.top - this.origin.top) / this.ratio,
      width: rect.width / this.ratio,
      height: rect.height / this.ratio,
    };
  }
  private entry(element: Element, parent: Entry | null, top: boolean, tag?: string): Entry {
    const box = this.local(element.getBoundingClientRect()),
      place = `${box.x} ${box.y} ${box.width} ${box.height}`;
    const known = this.entries.get(element);
    if (known && known.place === place) return known;
    const style = getComputedStyle(element),
      entry: Entry = {
        place,
        display: style.display,
        apart: style.position === 'absolute' || style.position === 'fixed',
        visible: style.visibility === 'visible',
        paints: paints(element, style),
        style: '',
        attributes: '',
        values: new Map(),
      };
    if (entry.display !== 'none') {
      const initial = this.base.of(element, tag),
        inherited = parent?.values;
      let text = '';
      for (let index = 0; index < style.length; index++) {
        const name = style.item(index);
        if (skipped.test(name)) continue;
        const value = style.getPropertyValue(name);
        entry.values.set(name, value);
        if (value === initial.get(name) && (!inherited || value === inherited.get(name))) continue;
        text += `${name}:${value};`;
      }
      // An image is compared with an image's defaults, and always at its own box.
      if (tag) text += `width:${style.width};height:${style.height};`;
      if (top) text += this.place;
      entry.style = escapeAttribute(text);
      if (element instanceof SVGElement) {
        // Attributes in a namespace, such as xlink:href, declare it on the element.
        const prefixes = new Set<string>();
        for (const attribute of element.attributes) {
          const { name, value, prefix, namespaceURI } = attribute;
          if (name === 'style' || name === 'class' || name === 'xmlns' || prefix === 'xmlns')
            continue;
          if (prefix && namespaceURI && !prefixes.has(prefix)) {
            prefixes.add(prefix);
            entry.attributes += ` xmlns:${prefix}="${escapeAttribute(namespaceURI)}"`;
          }
          entry.attributes += ` ${name}="${escapeAttribute(value)}"`;
        }
      }
    }
    this.entries.set(element, entry);
    return entry;
  }
  /** Whether an image can be drawn without tainting the picture. */
  private canRead(image: HTMLImageElement) {
    const src = image.currentSrc || image.src;
    if (!src || !image.complete || !image.naturalWidth) return false;
    if (src.startsWith('data:')) return true;
    let known = this.readable.get(src);
    if (known === undefined) {
      const probe = document.createElement('canvas');
      probe.width = probe.height = 1;
      const pen = probe.getContext('2d')!;
      try {
        pen.drawImage(image, 0, 0, 1, 1);
        pen.getImageData(0, 0, 1, 1);
        known = true;
      } catch {
        known = false;
      }
      this.readable.set(src, known);
    }
    return known;
  }
  /**
   * How a canvas or image shows, where its box and computed styles say all of it: none of it
   * or its ancestors is transformed, faded, filtered, masked or blended, and nothing rounds its
   * corners. Otherwise it is copied as an image like the rest.
   */
  private placement(element: HTMLCanvasElement | HTMLImageElement): Raster | null {
    const style = getComputedStyle(element),
      position = style.objectPosition.trim().split(/\s+/).map(length),
      view = viewInsets(style.getPropertyValue('object-view-box'));
    if (position.length !== 2 || position.some((value) => !value) || view === null) return null;
    if (rounded(style)) return null;
    let clip: Box | null = null;
    for (let at: Element | null = element; at; at = at.parentElement) {
      const own = at === element ? style : getComputedStyle(at);
      // The frame's own transform only scales it into the dialog.
      if (
        at !== this.root &&
        ['transform', 'translate', 'rotate', 'scale'].some((name) => !none(own, name))
      )
        return null;
      if (
        px(own.opacity || '1') !== 1 ||
        ['filter', 'backdrop-filter', 'clip-path', 'mask-image', '-webkit-mask-image'].some(
          (name) => !none(own, name),
        ) ||
        !none(own, 'mix-blend-mode', 'normal') ||
        !none(own, 'clip', 'auto')
      )
        return null;
      if (
        at !== element &&
        (own.overflowX !== 'visible' ||
          own.overflowY !== 'visible' ||
          /paint|strict|content/.test(own.contain))
      ) {
        if (rounded(own)) return null;
        clip = intersect(clip, inside(this.local(at.getBoundingClientRect()), own, false));
      }
      if (at === this.root) break;
    }
    return {
      source: element,
      box: inside(this.local(element.getBoundingClientRect()), style, true),
      clip,
      fit: style.objectFit,
      position: position as Length[],
      view,
      smooth: !/pixelated|crisp-edges|optimize-contrast/.test(style.imageRendering),
    };
  }
  /** The frame's elements as XHTML with inline styles, split into bands at drawn rasters. */
  copy(): Copy {
    this.forget(this.observer.takeRecords());
    this.origin = this.root.getBoundingClientRect();
    this.ratio = this.origin.width / (this.root.offsetWidth || 1) || 1;
    const parts: string[] = [],
      slots: Copy['slots'] = [],
      bands: Band[] = [{ paints: false, signature: [] }],
      rasters: Raster[] = [],
      spans: Copy['spans'] = [];
    type Owner = { band: number; visible: boolean; atomic: boolean };
    const slot = (band: number, visible: boolean) => {
      slots.push({ index: parts.length, band, visible });
      parts.push('');
    };
    const visit = (
      node: Node,
      parent: Entry | null,
      namespace: string | null,
      owner: Owner,
      top = false,
    ): Set<number> | undefined => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent || '';
        parts.push(escapeText(text));
        bands[owner.band].signature.push(text, owner.visible ? '1' : '0');
        if (owner.visible && text.trim()) bands[owner.band].paints = true;
        return new Set([owner.band]);
      }
      if (!(node instanceof Element)) return;
      const raster = node instanceof HTMLCanvasElement || node instanceof HTMLImageElement;
      // Other media are left out.
      if (!raster && node instanceof HTMLMediaElement) return;
      const entry = this.entry(node, parent, top, raster ? 'img' : undefined);
      if (entry.display === 'none') return;
      const band = owner.atomic ? owner.band : bands.length - 1,
        { visible } = entry,
        own = bands[band],
        start = parts.length,
        held = new Set([band]);
      own.signature.push(entry.place, entry.style, entry.attributes, visible ? '1' : '0');
      if (visible && entry.paints) own.paints = true;
      if (raster) {
        const open = `<img${namespace === xhtml ? '' : ` xmlns="${xhtml}"`} src="`;
        const readable = node instanceof HTMLCanvasElement || this.canRead(node);
        const drawn = !owner.atomic && visible && readable ? this.placement(node) : null;
        if (drawn || !visible) {
          // Its box holds its place, with its background and border, in this band.
          parts.push(`${open}${placeholder}" style="${entry.style}`);
          slot(band, visible);
          parts.push('"/>');
          if (drawn) {
            rasters.push(drawn);
            bands.push({ paints: false, signature: [] });
          }
        } else {
          const source = readable ? rasterURL(node) : '';
          if (!source) return;
          own.signature.push(source);
          if (visible) own.paints = true;
          parts.push(`${open}${escapeAttribute(source)}" style="${entry.style}`);
          slot(band, visible);
          parts.push('"/>');
        }
        if (entry.apart && !owner.atomic) spans.push({ start, end: parts.length, bands: held });
        return held;
      }
      const tag = node.localName,
        mine = node.namespaceURI || xhtml,
        svg = !owner.atomic && node instanceof SVGElement;
      // An SVG element and all it holds belong to one band.
      if (svg && visible && node.firstElementChild) own.paints = true;
      parts.push(
        `<${tag}${top || mine !== namespace ? ` xmlns="${mine}"` : ''}${entry.attributes} style="${entry.style}`,
      );
      slot(band, visible);
      parts.push('">');
      const inner = { band, visible, atomic: owner.atomic || svg };
      for (const child of node.childNodes)
        for (const each of visit(child, entry, mine, inner) ?? []) held.add(each);
      // It may clip what it holds in later bands too.
      for (let later = band + 1; later < bands.length; later++)
        bands[later].signature.push(entry.place, entry.style);
      parts.push(`</${tag}>`);
      if (entry.apart && !owner.atomic && !top)
        spans.push({ start, end: parts.length, bands: held });
      return held;
    };
    visit(this.root, null, null, { band: 0, visible: true, atomic: false }, true);
    spans.sort((a, b) => a.start - b.start);
    return { parts, slots, bands, rasters, spans };
  }
}
/**
 * A band's copy: its own elements visible and the others holding their places, but for those
 * out of flow, which hold no place, and hold nothing of the band, which are left out.
 */
function bandBody(copy: Copy, band: number) {
  const parts = copy.parts.slice();
  for (const slot of copy.slots)
    parts[slot.index] =
      slot.band === band && slot.visible ? 'visibility:visible;' : 'visibility:hidden;';
  let body = '',
    at = 0;
  for (const span of copy.spans) {
    if (span.start < at || span.bands.has(band)) continue;
    body += parts.slice(at, span.start).join('');
    at = span.end;
  }
  return body + parts.slice(at).join('');
}

/** The faces of the page's fonts that are in use, as rules with their files inlined. */
async function fontRules(signal: AbortSignal) {
  await document.fonts.ready;
  const loaded = new Set<string>();
  const descriptor = (family: string, weight: string, style: string, range: string) =>
    [
      family.replace(/["']/g, '').trim(),
      weight || 'normal',
      style || 'normal',
      range || 'U+0-10FFFF',
    ]
      .join('|')
      .toLowerCase();
  document.fonts.forEach((face) => {
    if (face.status === 'loaded')
      loaded.add(descriptor(face.family, face.weight, face.style, face.unicodeRange));
  });
  const rules: string[] = [];
  const read = async (url: string) => {
    const response = await fetch(url, { signal });
    if (!response.ok) throw Error(`${url}: ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return `data:${response.headers.get('content-type') || 'font/woff2'};base64,${btoa(binary)}`;
  };
  // Font faces at the top of each style sheet, in grouping rules and in imported sheets.
  const faces: { rule: CSSFontFaceRule; base: string }[] = [];
  const collect = (list: CSSRuleList, base: string) => {
    for (const rule of list) {
      if (rule instanceof CSSFontFaceRule) faces.push({ rule, base });
      else if (rule instanceof CSSImportRule && rule.styleSheet) readSheet(rule.styleSheet);
      else if ('cssRules' in rule) collect((rule as CSSGroupingRule).cssRules, base);
    }
  };
  const readSheet = (sheet: CSSStyleSheet) => {
    try {
      collect(sheet.cssRules, sheet.href || location.href);
    } catch {
      // A sheet from another origin cannot be read.
    }
  };
  for (const sheet of document.styleSheets) readSheet(sheet);
  for (const { rule, base } of faces) {
    const style = rule.style,
      key = descriptor(
        style.getPropertyValue('font-family'),
        style.getPropertyValue('font-weight'),
        style.getPropertyValue('font-style'),
        style.getPropertyValue('unicode-range'),
      );
    if (!loaded.has(key)) continue;
    const src = style.getPropertyValue('src'),
      match = /url\((["']?)([^"')]+)\1\)/.exec(src);
    if (!match) continue;
    const url = new URL(match[2], base).href;
    try {
      const inlined = await read(url);
      const descriptors = [
        'font-family',
        'font-weight',
        'font-style',
        'font-stretch',
        'unicode-range',
      ]
        .map((name) => [name, style.getPropertyValue(name)])
        .filter(([, value]) => value)
        .map(([name, value]) => `${name}:${value};`)
        .join('');
      rules.push(`@font-face{${descriptors}src:url("${inlined}");}`);
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') throw error;
    }
  }
  return rules.join('\n');
}

/** Composes the frame's video; resolves with the encoded file. */
export async function composeVideo(options: ExportOptions): Promise<ExportResult> {
  const { frame, image, site, signal } = options;
  const mediabunny = await import('mediabunny');
  const input = new mediabunny.Input({
    source: new mediabunny.UrlSource(options.source),
    formats: mediabunny.ALL_FORMATS,
  });
  const base = defaults();
  let output: InstanceType<typeof mediabunny.Output> | undefined;
  let copier: Copier | undefined;
  let added: Promise<void> = Promise.resolve();
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw Error('no video track');
    if (!(await track.canDecode())) throw Error('undecodable');
    // The frames' count, for the progress, and their span, from their packets alone.
    let total = 0,
      first = Infinity,
      last = -Infinity;
    for await (const packet of new mediabunny.EncodedPacketSink(track).packets(
      undefined,
      undefined,
      { metadataOnly: true },
    )) {
      aborted(signal);
      total++;
      first = Math.min(first, packet.timestamp);
      last = Math.max(last, packet.timestamp);
    }
    if (!total) throw Error('no frames');
    const pictureWidth = track.displayWidth,
      pictureHeight = track.displayHeight;
    site.setPicture(pictureWidth, pictureHeight, options.fit);
    const width = frame.clientWidth,
      height = frame.clientHeight;
    await site.settle(signal);
    const scale = exportScale({ width, height }, site.nativeScale(), devicePixelRatio || 1);
    site.setPixelRatio(scale);
    await site.settle(signal);
    aborted(signal);
    const fonts = await fontRules(signal);
    // Codecs take even sizes; the edge left over shows the background.
    const pixelWidth = 2 * Math.ceil((width * scale) / 2),
      pixelHeight = 2 * Math.ceil((height * scale) / 2);
    const canvas = document.createElement('canvas');
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const pen = canvas.getContext('2d')!,
      still = document.createElement('canvas');
    still.width = pictureWidth;
    still.height = pictureHeight;
    const stillPen = still.getContext('2d')!;
    // The mean rate, a hint for choosing the codec only: the frames keep their own times.
    const rate = total > 1 && last > first ? (total - 1) / (last - first) : 30;
    const codec = await mediabunny.getFirstEncodableVideoCodec(['avc', 'vp9'], {
      width: pixelWidth,
      height: pixelHeight,
      frameRate: rate,
      quality: mediabunny.QUALITY_HIGH,
    });
    if (!codec) throw Error('unsupported');
    output = new mediabunny.Output({
      format:
        codec === 'avc'
          ? new mediabunny.Mp4OutputFormat({ fastStart: 'in-memory' })
          : new mediabunny.WebMOutputFormat(),
      target: new mediabunny.BufferTarget(),
    });
    const source = new mediabunny.CanvasSource(canvas, { codec, quality: mediabunny.QUALITY_HIGH });
    output.addVideoTrack(source);
    await output.start();
    // The copy is laid out at the frame's CSS size and scaled with `zoom`, as Safari draws
    // the HTML in a `foreignObject` at its own size whatever the SVG's `viewBox` scales.
    copier = new Copier(
      frame,
      base,
      `margin:0;left:0;top:0;right:auto;bottom:auto;transform:none;zoom:${scale};`,
    );
    const size = `width="${width * scale}" height="${height * scale}"`,
      opening = encodeURIComponent(
        `<svg xmlns="${svgNamespace}" ${size}><style>${escapeText(fonts)}</style>` +
          `<foreignObject x="0" y="0" ${size}>`,
      ),
      closing = encodeURIComponent('</foreignObject></svg>');
    /** Each band's latest image, reused while what it shows stays the same. */
    const latest: { signature: string; image: Promise<HTMLImageElement> }[] = [];
    // Two frames' copies of the drawn canvases and images: a frame is composed once the next
    // is copied, while the extensions have drawn that one.
    const kept: HTMLCanvasElement[][] = [[], []];
    const keep = (
      raster: HTMLCanvasElement | HTMLImageElement,
      set: HTMLCanvasElement[],
      number: number,
    ) => {
      const copy = (set[number] ??= document.createElement('canvas')),
        width = raster instanceof HTMLCanvasElement ? raster.width : raster.naturalWidth,
        height = raster instanceof HTMLCanvasElement ? raster.height : raster.naturalHeight;
      if (copy.width !== width || copy.height !== height) {
        copy.width = width;
        copy.height = height;
      }
      const copyPen = copy.getContext('2d')!;
      copyPen.clearRect(0, 0, width, height);
      if (width && height) copyPen.drawImage(raster, 0, 0);
      return copy;
    };
    type Job = {
      layers: (Promise<HTMLImageElement> | null)[];
      rasters: Raster[];
      time: number;
      length: number;
    };
    let index = 0,
      copied = 0,
      start: number | undefined,
      waiting: Job | undefined;
    const compose = async (job: Job) => {
      const layers = await Promise.all(job.layers);
      aborted(signal);
      pen.fillStyle = options.background;
      pen.fillRect(0, 0, pixelWidth, pixelHeight);
      layers.forEach((layer, number) => {
        if (layer) pen.drawImage(layer, 0, 0, width * scale, height * scale);
        if (job.rasters[number]) drawRaster(pen, job.rasters[number], scale);
      });
      // The encoder takes the picture at once and encodes it while the next is composed.
      await added;
      added = source.add(job.time, job.length);
      added.catch(() => {});
      options.progress(Math.min(++index, total), total);
    };
    for await (const sample of new mediabunny.VideoSampleSink(track).samples()) {
      const time = sample.timestamp,
        length = sample.duration;
      try {
        aborted(signal);
        stillPen.clearRect(0, 0, pictureWidth, pictureHeight);
        sample.draw(stillPen, 0, 0, pictureWidth, pictureHeight);
      } finally {
        sample.close();
      }
      start ??= time;
      image.src = still.toDataURL();
      await image.decode();
      // The middle of the frame's interval, which every frame index rounds into.
      site.time({ time: time + length / 2, playing: false, rate: 1 });
      const copy = copier.copy(),
        set = kept[copied++ % 2];
      const job: Job = {
        layers: copy.bands.map((band, number) => {
          if (!band.paints) return null;
          const signature = band.signature.join('\u0000');
          if (latest[number]?.signature !== signature) {
            const composed = new Image();
            composed.src =
              'data:image/svg+xml;charset=utf-8,' +
              opening +
              encodeURIComponent(bandBody(copy, number)) +
              closing;
            const decoded = composed.decode().then(() => composed);
            // Handled at once, as a failure may come before its frame is composed.
            decoded.catch(() => {});
            latest[number] = { signature, image: decoded };
          }
          return latest[number].image;
        }),
        rasters: copy.rasters.map((raster, number) => ({
          ...raster,
          source: keep(raster.source, set, number),
        })),
        time: time - start,
        length,
      };
      if (waiting) await compose(waiting);
      waiting = job;
    }
    if (waiting) await compose(waiting);
    await added;
    aborted(signal);
    await output.finalize();
    aborted(signal);
    const buffer = (output.target as InstanceType<typeof mediabunny.BufferTarget>).buffer!;
    return {
      blob: new Blob([buffer], { type: codec === 'avc' ? 'video/mp4' : 'video/webm' }),
      extension: codec === 'avc' ? 'mp4' : 'webm',
    };
  } catch (error) {
    await added.catch(() => {});
    if (output && output.state !== 'finalized') await output.cancel();
    throw error;
  } finally {
    copier?.disconnect();
    base.remove();
    input.dispose();
  }
}
