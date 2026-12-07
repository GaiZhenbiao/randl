import type { MediaTime } from './extensions/host';

// A video item as its panel shows it, with what extensions draw over and beside it, composed
// into a new video frame by frame (docs/guides/workspace.md). The panel lays the item out in a
// frame of its own at the size it shows it, with an image in place of the player, and gives its
// extensions a larger pixel ratio. The file is decoded in order, each frame is shown in the
// image and reported to the extensions, which draw it, and the frame's elements are copied into
// an image through an SVG `foreignObject`: canvases and images as images, everything else as
// HTML and SVG with its computed styles and the fonts it uses. The images are encoded to H.264
// in MP4 (VP9 in WebM where the browser cannot encode H.264) at the file's own frame times.
// Pseudo-elements, CSS animations and the file's audio are left out.

/** What the exporter needs of the item's extension site. */
export type ExportSite = {
  time(media: MediaTime): void;
  setPicture(width: number, height: number, fit?: 'contain' | 'cover'): void;
  setPixelRatio(ratio: number | undefined): void;
  settle(): Promise<void>;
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
 * two, enough for a picture 720 pixels tall and for the video's native pixels, within 4K UHD.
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
  return Math.max(1, Math.min(wanted, limit) / 4);
}

// Computed styles are written out where they differ from the element's default or from its
// parent's, so inherited values hold in the copy. Custom properties, already resolved into the
// values, and interaction and motion are left out.
const skipped =
  /^(--|transition|animation|cursor|pointer-events|user-select|-webkit-user|caret|will-change|view-transition|content-visibility|contain-intrinsic)/;
function defaults() {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
  document.body.append(frame);
  const doc = frame.contentDocument!,
    known = new Map<string, Map<string, string>>();
  return {
    of(element: Element) {
      const key = element.namespaceURI + ' ' + element.localName;
      let values = known.get(key);
      if (!values) {
        const blank = doc.createElementNS(element.namespaceURI, element.localName);
        (element instanceof SVGElement && element.localName !== 'svg'
          ? doc.body.appendChild(doc.createElementNS('http://www.w3.org/2000/svg', 'svg'))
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

const canvasURL = (canvas: HTMLCanvasElement) =>
  canvas.width && canvas.height ? canvas.toDataURL() : '';
/** An image as a data URL; one from another origin, which cannot be read, is left out. */
function imageURL(image: HTMLImageElement) {
  const src = image.currentSrc || image.src;
  if (!src || src.startsWith('data:')) return src;
  if (!image.complete || !image.naturalWidth) return '';
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  try {
    canvas.getContext('2d')!.drawImage(image, 0, 0);
    return canvas.toDataURL();
  } catch {
    return '';
  }
}
const escapeText = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttribute = (text: string) => escapeText(text).replace(/"/g, '&quot;');

/** The frame's elements as XHTML with inline styles, canvases and the video as images. */
function serialize(root: HTMLElement, base: ReturnType<typeof defaults>) {
  const parts: string[] = [];
  const declarations = (element: Element, parent: CSSStyleDeclaration | null, extra = '') => {
    const style = getComputedStyle(element),
      initial = base.of(element);
    let text = '';
    for (let index = 0; index < style.length; index++) {
      const name = style.item(index);
      if (skipped.test(name)) continue;
      const value = style.getPropertyValue(name);
      if (value === initial.get(name) && (!parent || value === parent.getPropertyValue(name)))
        continue;
      text += `${name}:${value};`;
    }
    return { style, text: text + extra };
  };
  const visit = (node: Node, parent: CSSStyleDeclaration | null, top = false) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(escapeText(node.textContent || ''));
      return;
    }
    if (!(node instanceof Element)) return;
    const computed = getComputedStyle(node);
    if (computed.display === 'none') return;
    // The frame sits at the copy's origin.
    const place = top ? 'margin:0;left:0;top:0;right:auto;bottom:auto;transform:none;' : '';
    if (node instanceof HTMLCanvasElement || node instanceof HTMLImageElement) {
      const source = node instanceof HTMLCanvasElement ? canvasURL(node) : imageURL(node);
      const { text } = declarations(node, parent, place);
      if (source)
        parts.push(`<img src="${escapeAttribute(source)}" style="${escapeAttribute(text)}"/>`);
      return;
    }
    // Other media are left out.
    if (node instanceof HTMLMediaElement) return;
    const tag = node.localName,
      { style, text } = declarations(node, parent, place);
    let attributes = '';
    if (top) attributes += ' xmlns="http://www.w3.org/1999/xhtml"';
    if (node instanceof SVGElement) {
      if (tag === 'svg') attributes += ' xmlns="http://www.w3.org/2000/svg"';
      for (const { name, value } of node.attributes)
        if (name !== 'style' && name !== 'class' && !name.startsWith('xmlns'))
          attributes += ` ${name}="${escapeAttribute(value)}"`;
    }
    parts.push(`<${tag}${attributes} style="${escapeAttribute(text)}">`);
    for (const child of node.childNodes) visit(child, style);
    parts.push(`</${tag}>`);
  };
  visit(root, null, true);
  return parts.join('');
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
  for (const sheet of document.styleSheets) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    for (const rule of list) {
      if (!(rule instanceof CSSFontFaceRule)) continue;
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
      const url = new URL(match[2], sheet.href || location.href).href;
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
  let pending: Promise<void> = Promise.resolve();
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw Error('no video track');
    if (!(await track.canDecode())) throw Error('undecodable');
    // The frames' count, for the progress, from their packets alone.
    let total = 0;
    for await (const _ of new mediabunny.EncodedPacketSink(track).packets(undefined, undefined, {
      metadataOnly: true,
    })) {
      aborted(signal);
      total++;
    }
    if (!total) throw Error('no frames');
    const pictureWidth = track.displayWidth,
      pictureHeight = track.displayHeight;
    site.setPicture(pictureWidth, pictureHeight, options.fit);
    const width = frame.clientWidth,
      height = frame.clientHeight;
    await site.settle();
    const scale = exportScale({ width, height }, site.nativeScale(), devicePixelRatio || 1);
    site.setPixelRatio(scale);
    await site.settle();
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
    const duration = await track.computeDuration(),
      rate = duration > 0 ? total / duration : 30;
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
    output.addVideoTrack(source, { frameRate: rate });
    await output.start();
    let index = 0,
      start: number | undefined;
    // Each frame's image decodes and encodes while the next frame is shown and copied.
    for await (const sample of new mediabunny.VideoSampleSink(track).samples()) {
      const time = sample.timestamp,
        length = sample.duration;
      try {
        aborted(signal);
        sample.draw(stillPen, 0, 0, pictureWidth, pictureHeight);
      } finally {
        sample.close();
      }
      start ??= time;
      image.src = still.toDataURL();
      await image.decode();
      // The middle of the frame's interval, which every frame index rounds into.
      site.time({ time: time + length / 2, playing: false, rate: 1 });
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" ` +
        `viewBox="0 0 ${width} ${height}"><style>${escapeText(fonts)}</style>` +
        `<foreignObject x="0" y="0" width="${width}" height="${height}">${serialize(frame, base)}</foreignObject></svg>`;
      const composed = new Image();
      composed.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      const decoded = composed.decode();
      await pending;
      const done = ++index,
        at = time - start;
      pending = decoded.then(async () => {
        pen.fillStyle = options.background;
        pen.fillRect(0, 0, pixelWidth, pixelHeight);
        pen.drawImage(composed, 0, 0, width * scale, height * scale);
        await source.add(at, length);
        options.progress(Math.min(done, total), total);
      });
      // A failure stops the loop at the next frame rather than going unhandled meanwhile.
      pending.catch(() => {});
    }
    await pending;
    await output.finalize();
    const buffer = (output.target as InstanceType<typeof mediabunny.BufferTarget>).buffer!;
    return {
      blob: new Blob([buffer], { type: codec === 'avc' ? 'video/mp4' : 'video/webm' }),
      extension: codec === 'avc' ? 'mp4' : 'webm',
    };
  } catch (error) {
    await pending.catch(() => {});
    if (output && output.state !== 'finalized') await output.cancel();
    throw error;
  } finally {
    base.remove();
    input.dispose();
  }
}
