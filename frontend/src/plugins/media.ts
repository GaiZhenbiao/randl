import { chevronIcon, downloadIcon, playIcon } from './icons';
import { Carousel, TileGrid } from './tile-view';
import {
  attachPlayer,
  autoplaying,
  detach,
  detachPlayers,
  heldBack,
  hold,
  holdPlayers,
  pausePlayers,
  takeOver,
} from '../media-playback';
import { axisPosition } from '../media-axis';
import { cachedPoster, loadPoster } from '../media-poster';
import { color } from '../run-colors';
import panelLimits from '../../../backend/src/panel-limits.json';
import { mediaItems, type MediaItem } from '../../../backend/src/media-items';
import type { MediaEntry, PanelContext, Renderer } from '../types';
import type { ExtensionsAPI, Site, SiteUse } from '../extensions/host';
import { mediaClock } from '../extensions/clock';
import { videoControls } from './video-controls';

// Image, audio and video panels: a virtualized grid of tiles, one per logged file, at the
// host's item size; a logged list (W&B `images/separated`, `videos`, `audio`) is one tile per
// file. Coverflow shows one file at a time: a run's files, with run tabs, or the runs. Tables
// keep one table at a time.
// A file whose history row arrived before its upload is `missing` until the upload changes
// the entry; its tile then rebuilds and loads the file and its poster.
type Tile = {
  entry: MediaEntry;
  item?: MediaItem;
  index: number;
  files: number;
  missing?: boolean;
};
/** What a Coverflow shows: see `sync`. */
type Flow = { key?: string; position: number; tab: number; tabs: boolean; items: Tile[] };
const newFlow = (): Flow => ({ position: 0, tab: 0, tabs: false, items: [] });
const captionHeight = 20,
  headerHeight = 28,
  tileCap = 200,
  /** Height below Coverflow's current file, for its caption. */
  footerHeight = 28;
// The logged digest lets the browser reuse a file without asking the server.
function preview(entry: MediaEntry, path: string, digest?: string, route = 'run-file-preview') {
  return (
    `/api/${route}?run=` +
    encodeURIComponent(entry.run) +
    '&path=' +
    encodeURIComponent(path) +
    (digest ? '&digest=' + encodeURIComponent(digest) : '')
  );
}
const source = (tile: Tile) => preview(tile.entry, tile.item!.path, tile.item!.sha256);
const contentKey = (tile: Tile) => tile.item!.sha256 || tile.entry.run + '\0' + tile.item!.path;
/** Width over height of files whose size was not logged, learned from their posters and images. */
const learned = new Map<string, number>();
function learn(tile: Tile, width: number, height: number) {
  if (!width || !height) return false;
  const key = contentKey(tile),
    ratio = width / height,
    old = learned.get(key);
  learned.delete(key);
  learned.set(key, ratio);
  if (learned.size > 5000) learned.delete(learned.keys().next().value!);
  return !old || Math.abs(old - ratio) > 0.01;
}
/** Width over height from the logged or learned size, or undefined. */
function ratio(tile: Tile) {
  const { width, height } = tile.item || {};
  return width && height ? width / height : tile.item ? learned.get(contentKey(tile)) : undefined;
}
/** A grid tile's aspect, within 1:2 and 3:1. */
const gridAspect = (aspect: number) => Math.max(1 / 2, Math.min(3, aspect));
/** Nearest items searched for a known aspect. */
const nearestItems = 50;
export function create({
  element,
  extensions,
}: {
  element: HTMLElement;
  extensions?: ExtensionsAPI;
}): Renderer {
  let controller: AbortController | undefined,
    grid: TileGrid | undefined,
    carousel: Carousel | undefined,
    ctx: PanelContext | undefined,
    tiles: Tile[] = [],
    /** Each entry's tiles: one entry per run (or per step). */
    groups: Tile[][] = [],
    gridLayout: Parameters<TileGrid['layout']>[0] | undefined,
    shown = '',
    /** What the panel's settings give every item it shows (`shown` without the entries). */
    looks = '';
  const owner = {},
    icons = new Map<HTMLElement, () => void>(),
    /** What Coverflow shows, kept while the panel stays. */
    flow = newFlow();
  const kind = () => ctx!.panel.plugin;
  // Panel extensions (docs/reference/panel-extensions.md): each item is a `media.item` site,
  // which lays the file out with the slots of the extensions on there and lets them draw over
  // it. A video's site follows the frame it shows.
  const point = 'media.item',
    sites = new Map<HTMLElement, Site>();
  /**
   * Whether extensions may show at items, which then keep a status for their notices on the
   * caption line and fit grid tiles to the panel's height.
   */
  let extensionsShown = false;
  const companionOf = (tile: Tile) => (tile.item ? tile.entry.companions?.[tile.item.path] : undefined);
  /** The box inside a frame that holds the file itself, beside the extensions' slots. */
  const contentOf = (frame: HTMLElement) =>
    frame.querySelector<HTMLElement>(':scope > .media-box') || frame;
  /** What a site of a tile's file shows: the item and its companion data. */
  function siteItem(tile: Tile) {
    const { entry } = tile,
      item = tile.item!,
      announced = companionOf(tile);
    return {
      item: {
        run: entry.run,
        runName: entry.runName,
        metric: entry.metric,
        step: entry.step,
        path: item.path,
        ...(item.sha256 ? { sha256: item.sha256 } : {}),
        ...(item.width ? { width: item.width, height: item.height } : {}),
      },
      ...(announced
        ? { companion: { ...announced, url: preview(entry, announced.path, announced.digest) } }
        : {}),
    };
  }
  function attachSite(tile: Tile, frame: HTMLElement, use: SiteUse) {
    if (!extensions || !tile.item) return;
    if (!companionOf(tile) && !extensions.has(point)) return;
    let site: Site | undefined = undefined;
    site = extensions.mount(point, {
        container: frame,
        content: contentOf(frame),
        ...siteItem(tile),
        use,
        status: use !== 'peek',
        // A video showing extensions has no full-screen button (`.media-extended`), as the
        // browser's full screen shows the bare video. Its play button moves to a corner, off
        // what the extensions draw over the picture.
        // The item drops its caption line, whose space the tile gives back.
        onActive: (active) => {
          frame.classList.toggle('media-extended', active);
          downloadButton(tile, frame, use, active);
          // Grid tiles decide their items' heights; a Coverflow neighbour may show none.
          if (use === 'tile') markExtended(contentKey(tile), active);
          placeCaption(frame);
        },
        // An extension that crops the file or sizes its slots gives the item its own aspect.
        // Each site reports its own, as a grid tile, Quick Look and Coverflow may show one file.
        // A site released with its frame leaves its aspect behind for the item's next site, so
        // a grid that lays its tiles out anew keeps their heights.
        onAspect: (aspect) => {
          const key = contentKey(tile),
            before = knownAspect(key);
          let reports = siteAspects.get(key);
          if (aspect) {
            lingering.delete(key);
            if (!reports) siteAspects.set(key, (reports = new Map()));
            if (reports.get(site!) === aspect) return;
            reports.set(site!, aspect);
          } else {
            const last = reports?.get(site!);
            if (!reports?.delete(site!)) return;
            if (!reports.size) siteAspects.delete(key);
            if (site === releasing && last) {
              if (!reports.size) lingering.set(key, last);
              return;
            }
            lingering.delete(key);
          }
          // Only a changed aspect lays the items out again: a new site of an item usually
          // reports the one its released site left behind.
          const after = knownAspect(key);
          if (before === after || (before && after && Math.abs(before - after) < 1e-9)) return;
          reflow();
        },
      });
    const { item } = tile;
    if (item.width && item.height) site.setPicture(item.width, item.height, pictureFit(use));
    // A site with nothing to show says so here, as it reports only changes, and an aspect a
    // released site left behind no longer holds.
    if (!site.active && use === 'tile') {
      markExtended(contentKey(tile), false);
      if (lingering.delete(contentKey(tile))) reflow();
    }
    sites.set(frame, site);
    siteKeys.set(frame, contentKey(tile));
    syncMedia(frame);
  }
  /**
   * A video that extensions draw on has a button that downloads it as shown: the video with
   * what they draw over and beside it, composed frame by frame (media-export.ts).
   */
  function downloadButton(tile: Tile, frame: HTMLElement, use: SiteUse, active: boolean) {
    const old = frame.querySelector<HTMLElement>(':scope > .media-download');
    if (old) {
      releaseIcon(old);
      old.remove();
    }
    if (!active || use === 'peek' || kind() !== 'video') return;
    const button = document.createElement('button'),
      label = ctx!.translate('media.tile.download', { name: name(tile) });
    button.type = 'button';
    button.className = 'media-download bx--btn bx--btn--ghost bx--btn--icon-only';
    button.setAttribute('aria-label', label);
    button.title = label;
    if (frame.closest('.tile-grid')) button.tabIndex = -1;
    icons.set(button, downloadIcon(button));
    button.onclick = (event) => {
      event.stopPropagation();
      void exportVideo(tile, frame, use);
    };
    frame.append(button);
  }
  /** The composition running, which the panel stops when it goes. */
  let exporting: AbortController | undefined;
  /**
   * Composes a tile's video as the frame shows it, in a dialog that shows the composition and
   * its progress, and downloads it. The dialog lays the item out again at the frame's size with
   * a site of its own, so the tile's player and its sound are left alone.
   */
  async function exportVideo(tile: Tile, from: HTMLElement, use: SiteUse) {
    if (exporting || !extensions || !tile.item) return;
    const controller = (exporting = new AbortController()),
      dialog = document.createElement('dialog'),
      title = document.createElement('h2'),
      stage = document.createElement('div'),
      frame = document.createElement('div'),
      box = document.createElement('div'),
      image = document.createElement('img'),
      bar = document.createElement('progress'),
      status = document.createElement('p'),
      cancel = document.createElement('button');
    dialog.className = 'media-export';
    title.className = 'media-export-title';
    title.textContent = ctx!.translate('media.export.title');
    dialog.setAttribute('aria-label', title.textContent);
    stage.className = 'media-export-stage';
    frame.className = 'media-frame media-extended';
    const width = from.clientWidth,
      height = from.clientHeight;
    frame.style.width = width + 'px';
    frame.style.height = height + 'px';
    // The frame's own background, as Coverflow's differs from the grid's.
    frame.style.background = getComputedStyle(from).backgroundColor;
    box.className = 'media-box';
    image.className = 'media-poster';
    image.alt = '';
    box.append(image);
    frame.append(box);
    stage.append(frame);
    bar.className = 'media-export-progress';
    status.className = 'media-export-status';
    status.setAttribute('role', 'status');
    status.textContent = ctx!.translate('media.export.preparing');
    cancel.type = 'button';
    cancel.className = 'bx--btn bx--btn--secondary';
    cancel.textContent = ctx!.translate('common.action.cancel');
    cancel.onclick = () => dialog.close();
    dialog.append(title, stage, bar, status, cancel);
    element.append(dialog);
    // The composition shows whole, scaled down where the dialog is smaller than the frame.
    const fit = () => {
      const room = Math.min(1, (window.innerWidth - 96) / width, (window.innerHeight - 240) / height);
      frame.style.transform = `scale(${Math.max(0.1, room)})`;
      stage.style.width = width * Math.max(0.1, room) + 'px';
      stage.style.height = height * Math.max(0.1, room) + 'px';
    };
    fit();
    window.addEventListener('resize', fit);
    dialog.addEventListener('close', () => controller.abort());
    // A panel laid out anew may remove the dialog, which then closes without its close event.
    const detached = new MutationObserver(() => {
      if (!dialog.isConnected) controller.abort();
    });
    detached.observe(element, { childList: true });
    dialog.showModal();
    const site = extensions.mount(point, {
      container: frame,
      content: box,
      ...siteItem(tile),
      use,
      status: false,
    });
    if (tile.item.width && tile.item.height)
      site.setPicture(tile.item.width, tile.item.height, pictureFit(use));
    site.setMedia(image);
    try {
      const { composeVideo } = await import('../media-export');
      const own = getComputedStyle(from).backgroundColor,
        background =
          own && own !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(own)
            ? own
            : getComputedStyle(element).getPropertyValue('--cds-background').trim();
      const result = await composeVideo({
        frame,
        image,
        source: source(tile),
        site,
        fit: pictureFit(use),
        background: background || (ctx!.dark ? '#161616' : '#ffffff'),
        signal: controller.signal,
        progress: (done, total) => {
          bar.max = total;
          bar.value = done;
          status.textContent = ctx!.translate('media.export.progress', { done, total });
        },
      });
      if (controller.signal.aborted) return;
      const link = document.createElement('a'),
        url = URL.createObjectURL(result.blob);
      link.href = url;
      link.download = exportName(tile) + '.' + result.extension;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      dialog.close();
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = (error as Error).message;
        status.textContent = ctx!.translate(
          message === 'unsupported'
            ? 'media.export.unsupported'
            : message === 'undecodable'
              ? 'media.export.undecodable'
              : 'media.export.failed',
          { message },
        );
        cancel.textContent = ctx!.translate('common.action.close');
        bar.hidden = true;
      }
    } finally {
      detached.disconnect();
      window.removeEventListener('resize', fit);
      site.destroy();
      if (exporting === controller) exporting = undefined;
      if (!dialog.open) dialog.remove();
      else dialog.addEventListener('close', () => dialog.remove(), { once: true });
    }
  }
  /** A composed video's file name: its run, metric, step and item. */
  function exportName(tile: Tile) {
    const { entry } = tile,
      parts = [
        entry.runName || entry.run.split('/').at(-1)!,
        entry.metric,
        entry.step === undefined || entry.step === null ? '' : 'step' + entry.step,
        tile.files > 1 ? String(tile.index + 1) : '',
      ];
    return parts
      .filter(Boolean)
      .join('_')
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '');
  }
  /** Items' aspects as their extensions lay them out, by content and site. */
  const siteAspects = new Map<string, Map<Site, number>>();
  /** The last aspect of items whose sites were released, until a site of theirs reports. */
  const lingering = new Map<string, number>();
  /** The site being released. */
  let releasing: Site | undefined;
  /**
   * The items, by content, where extensions show, which have no caption line. A frame released
   * with its site leaves its item's state as it was, so a grid that lays its tiles out anew
   * keeps their heights.
   */
  const extendedItems = new Set<string>();
  function markExtended(key: string, active: boolean) {
    if (extendedItems.has(key) === active) return;
    if (active) extendedItems.add(key);
    else extendedItems.delete(key);
    reflow();
  }
  /** Each frame's caption line. */
  const captionLines = new WeakMap<HTMLElement, HTMLElement>();
  /**
   * An item that extensions draw has no caption line, as they identify it themselves; its
   * extension status, shown only with a notice, moves to the frame's upper right corner.
   */
  function placeCaption(frame: HTMLElement) {
    const line = captionLines.get(frame),
      site = sites.get(frame);
    if (!line || !site) return;
    const extended = site.active;
    line.hidden = extended;
    if (site.status) {
      site.status.classList.toggle('extension-status-corner', extended);
      (extended ? frame : line).append(site.status);
    }
  }
  /** Tells a frame's site which element shows the file now. */
  function syncMedia(frame: HTMLElement) {
    const box = contentOf(frame);
    sites
      .get(frame)
      ?.setMedia(
        box.querySelector('video') ||
          box.querySelector<HTMLImageElement>('img.media-poster, img') ||
          null,
      );
  }
  /** How a tile's file fits its box: images may fill grid tiles, cropped (option `fit`). */
  const pictureFit = (use: SiteUse) =>
    kind() === 'image' && use === 'tile' && ctx!.options.fit === 'cover' ? 'cover' : 'contain';
  // Extensions turned on or off, or moved, change items' sizes; the sites follow the panel's
  // choices themselves, so the items stay and only lay out again.
  // What released sites left behind may no longer hold, so items without a site forget it.
  const stopWatching = extensions?.onChange(() => {
    lingering.clear();
    const live = new Set(siteKeys.values());
    for (const key of extendedItems) if (!live.has(key)) extendedItems.delete(key);
    reflow();
  });
  /** The item each frame with a site shows, by content. */
  const siteKeys = new Map<HTMLElement, string>();
  function releaseSite(frame: HTMLElement) {
    siteKeys.delete(frame);
    releasing = sites.get(frame);
    releasing?.destroy();
    releasing = undefined;
    sites.delete(frame);
  }
  // Coverflow with run tabs shows one run alone. The host is told which, so its slider spans
  // that run's media (docs/reference/panel-api.md).
  let announced: string | undefined;
  function announceRun(run: string | undefined) {
    if (run === announced) return;
    announced = run;
    element.dispatchEvent(new CustomEvent('randl:media-run', { detail: { run }, bubbles: true }));
  }
  /** Says that a run has no media at or before the position shown on the X axis. */
  const noEntry = () => {
    const axis = ctx!.data.xAxis || '_step',
      x = ctx!.data.x ?? 0;
    return axis === '_step'
      ? ctx!.translate('media.tile.noEntry', { step: x })
      : ctx!.translate('media.tile.noEntryAt', {
          position: axisPosition(axis, x, ctx!.translate, ctx!.locale),
        });
  };
  const fullscreen = () => {
    const shown = document.fullscreenElement;
    return !!shown && element.contains(shown);
  };
  // Media is held when the whole panel leaves the viewport, except a full-screen video.
  const visibility = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting && !fullscreen()) holdPlayers(owner);
  });
  visibility.observe(element);
  // A video plays while any part of its tile is on screen. When the tile has left entirely, an
  // autoplaying video is released and one the viewer started or took over is held, to resume
  // when the tile returns. Autoplay starts a video while its tile is on screen, with the sound
  // the viewer last chose in the panel's videos, muted until they turn it on; the playback
  // limits keep the newest. Reduced motion turns it off.
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)'),
    autoplay = () => kind() === 'video' && ctx!.options.autoplay === true && !reducedMotion.matches,
    framed = new WeakMap<HTMLElement, Tile>(),
    onScreen = new Set<HTMLElement>();
  const watched = new IntersectionObserver((records) => {
    for (const record of records) {
      const frame = record.target as HTMLElement;
      if (record.isIntersecting) {
        onScreen.add(frame);
        autostart(frame);
      } else {
        onScreen.delete(frame);
        const media = frame.querySelector('video');
        if (!media || media === document.fullscreenElement) continue;
        if (autoplaying(media)) detach(media);
        else hold(media);
      }
    }
  });
  function autostart(frame: HTMLElement) {
    const tile = framed.get(frame),
      media = frame.querySelector('video');
    if (!tile || document.hidden) return;
    // Held autoplay resumes only while autoplay is still on.
    if (media) {
      if (heldBack(media) && (autoplay() || !autoplaying(media)))
        void media.play().catch(() => {});
    } else if (autoplay()) startPlayer(tile, frame, true);
  }
  // Whether the viewer wants sound: the last mute or unmute in any of the panel's players,
  // through the browser's own control or the M key. The panel's own assignments are not
  // choices; a choice makes an autoplaying player the viewer's.
  let sound = false;
  const assigned = new WeakMap<HTMLMediaElement, boolean>();
  function mute(media: HTMLMediaElement, muted: boolean) {
    assigned.set(media, muted);
    media.muted = muted;
  }
  function choose(this: HTMLMediaElement) {
    if (this.muted === assigned.get(this)) return;
    assigned.set(this, this.muted);
    sound = !this.muted;
    takeOver(this);
  }
  // The workspace holds media while the page is hidden; the panel resumes it on return.
  const resume = () => {
    for (const frame of onScreen) autostart(frame);
  };
  document.addEventListener('visibilitychange', resume);
  // Posters load for frames near the view, a few at a time, and stop when a frame leaves.
  const posterLoads = new Map<HTMLElement, AbortController>();
  const posterView = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        if (!record.isIntersecting) continue;
        const frame = record.target as HTMLElement,
          tile = framed.get(frame);
        posterView.unobserve(frame);
        if (!tile?.item || posterLoads.has(frame)) continue;
        const load = new AbortController();
        posterLoads.set(frame, load);
        void loadPoster(
          contentKey(tile),
          preview(tile.entry, tile.item.path, tile.item.sha256, 'run-file-poster'),
          source(tile),
          load.signal,
        ).then((poster) => {
          if (posterLoads.get(frame) === load) posterLoads.delete(frame);
          if (!poster || load.signal.aborted) return;
          showPoster(frame, poster.url);
          sites.get(frame)?.setPicture(poster.width, poster.height);
          if (learned(tile, poster.width, poster.height)) reflow();
        });
      }
    },
    { rootMargin: '100px' },
  );
  function showPoster(frame: HTMLElement, url: string) {
    const image = frame.querySelector<HTMLImageElement>('.media-poster');
    if (image) image.src = url;
    const media = frame.querySelector('video');
    if (media && !media.poster) media.poster = url;
  }
  // Sizes are shared by every panel, so a file this panel laid out without its size lays out
  // again once its poster, image or video shows it here, even when another panel learned it.
  const guessed = new Set<string>();
  function sized(tile: Tile) {
    const known = ratio(tile);
    if (known === undefined && tile.item) guessed.add(contentKey(tile));
    return known;
  }
  function learned(tile: Tile, width: number, height: number) {
    if (!width || !height) return false;
    const fresh = guessed.delete(contentKey(tile));
    return learn(tile, width, height) || fresh;
  }
  // A learned aspect lays out Coverflow's items and the grid on the next frame; the grid waits
  // while full screen would lose its tile.
  let reflowFrame = 0;
  function reflow() {
    if (reflowFrame) return;
    reflowFrame = requestAnimationFrame(() => {
      reflowFrame = 0;
      for (const made of views.keys()) made.layout();
      if (!carousel && grid && gridLayout && !fullscreen()) layoutGrid(false);
    });
  }
  // Rows the layout keeps keep their tiles, whose files may have new heights.
  function layoutGrid(rebuild: boolean) {
    grid!.layout(gridLayout!, rebuild);
    for (const [index, cell] of grid!.cells)
      cell.querySelector<HTMLElement>('.media-frame')!.style.height =
        frameHeight(index, grid!.tileWidth) + 'px';
  }
  // A file whose size is not known (the server reads videos' sizes from their headers) takes
  // the aspect of the nearest known file among the items, usually its run's, or 16:9, and
  // moves to its own once its poster, image or video shows it. Grid tiles and Coverflow share it.
  function shape(items: Tile[], index: number) {
    const own = items[index] && sized(items[index]);
    if (own) return own;
    for (let distance = 1; distance <= nearestItems && distance < items.length; distance++)
      for (const at of [index - distance, index + distance]) {
        const known = items[at] && ratio(items[at]);
        if (known) return known;
      }
    return 16 / 9;
  }
  /** The aspect of a file with the slots of the extensions on at its item. */
  /** The aspect an item's extensions gave it, from a site of it or one released. */
  function knownAspect(key: string) {
    const reports = siteAspects.get(key);
    return (reports && reports.values().next().value) || lingering.get(key);
  }
  function itemAspect(items: Tile[], index: number) {
    const key = items[index]?.item && contentKey(items[index]),
      known = key && knownAspect(key);
    if (known) return known;
    const aspect = shape(items, index),
      declared = items[index] && companionOf(items[index])?.extensions;
    return extensions ? extensions.aspect(point, aspect, declared) : aspect;
  }
  /** A grid tile's file height: its own aspect, also in a row of taller tiles. */
  const frameHeight = (index: number, width: number) =>
    Math.round(width / gridAspect(itemAspect(tiles, index)));
  function name(tile: Tile) {
    return tile.item?.caption ?? caption(tile);
  }
  function caption(tile: Tile) {
    const { entry } = tile;
    if (ctx!.panel.settings?.mediaAcross === 'steps')
      return tile.files > 1
        ? ctx!.translate('media.tile.stepItem', { step: entry.step!, index: tile.index + 1 })
        : ctx!.translate('media.tile.step', { step: entry.step! });
    const run = entry.runName || entry.run.split('/').at(-1)!;
    return tile.files > 1
      ? ctx!.translate('media.tile.caption', { run, index: tile.index + 1 })
      : run;
  }
  // A video or audio tile that is not playing: the video's first frame and a play button,
  // which is a tab stop only outside the grid (the grid's tile takes the keys).
  function placeholder(tile: Tile, frame: HTMLElement, tabbable = !frame.closest('.tile-grid')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'media-play bx--btn bx--btn--ghost bx--btn--icon-only';
    const label = ctx!.translate('media.tile.play', { name: name(tile) });
    button.setAttribute('aria-label', label);
    button.title = label;
    if (!tabbable) button.tabIndex = -1;
    icons.set(button, playIcon(button));
    button.onclick = () => startPlayer(tile, frame);
    const box = contentOf(frame);
    for (const old of box.querySelectorAll('button')) releaseIcon(old);
    box.replaceChildren();
    if (kind() === 'video') box.append(posterImage(tile, frame));
    box.append(button);
    syncMedia(frame);
  }
  function posterImage(tile: Tile, frame: HTMLElement) {
    const image = document.createElement('img');
    image.className = 'media-poster';
    image.alt = '';
    image.decoding = 'async';
    const known = cachedPoster(contentKey(tile));
    if (!known) {
      if (!posterLoads.has(frame)) posterView.observe(frame);
    } else {
      image.src = known.url;
      if (learned(tile, known.width, known.height)) reflow();
    }
    return image;
  }
  // Players mount on activation and play within the gesture, or muted for autoplay.
  function startPlayer(tile: Tile, frame: HTMLElement, auto = false) {
    const media = document.createElement(kind() === 'audio' ? 'audio' : 'video'),
      site = sites.get(frame);
    // Audio has the browser's controls; a video has the dashboard's (video-controls.ts), which
    // sit above what extensions draw and are the same in every browser.
    media.controls = media instanceof HTMLAudioElement;
    media.preload = 'metadata';
    mute(media, auto && !sound);
    media.addEventListener('volumechange', choose);
    if (media instanceof HTMLVideoElement) {
      media.playsInline = true;
      media.loop = ctx!.options.loop === true;
      const poster = cachedPoster(contentKey(tile));
      if (poster) media.poster = poster.url;
      media.addEventListener(
        'loadedmetadata',
        () => {
          if (learned(tile, media.videoWidth, media.videoHeight) && views.size) reflow();
        },
        { once: true },
      );
    }
    media.src = source(tile);
    const tabbable = !frame.closest('.tile-grid');
    if (!tabbable) media.tabIndex = -1;
    const box = contentOf(frame);
    for (const button of box.querySelectorAll('button')) releaseIcon(button);
    box.replaceChildren(media);
    syncMedia(frame);
    const stopControls =
      media instanceof HTMLVideoElement
        ? videoControls(
            media,
            box,
            frame,
            {
              label: ctx!.translate('media.controls.label'),
              play: ctx!.translate('media.controls.play'),
              pause: ctx!.translate('media.controls.pause'),
              seek: ctx!.translate('media.controls.seek'),
              mute: ctx!.translate('media.controls.mute'),
              unmute: ctx!.translate('media.controls.unmute'),
              volume: ctx!.translate('media.controls.volume'),
              fullScreen: ctx!.translate('media.controls.fullScreen'),
            },
            tabbable,
          )
        : undefined;
    let stopClock: (() => void) | undefined;
    if (site && media instanceof HTMLVideoElement) {
      stopClock = mediaClock(media, (time) => site.time(time));
      media.addEventListener('loadedmetadata', () =>
        site.setPicture(media.videoWidth, media.videoHeight),
      );
    }
    attachPlayer(
      owner,
      media,
      () => {
        stopClock?.();
        stopControls?.();
        site?.time({ time: 0, playing: false, rate: 1 });
        if (frame.isConnected) placeholder(tile, frame, tabbable);
      },
      auto,
    );
    // A browser that refuses autoplay with sound plays the video muted; the choice stands.
    void media.play().catch((error: unknown) => {
      if (!auto || media.muted || (error as DOMException).name !== 'NotAllowedError') return;
      mute(media, true);
      void media.play().catch(() => {});
    });
  }
  function releaseIcon(button: Element) {
    icons.get(button as HTMLElement)?.();
    icons.delete(button as HTMLElement);
  }
  // A file's view: the image, or for audio and video the poster and a play button. Coverflow's
  // neighbors are decorative previews and never load players.
  function frame(tile: Tile, use: 'tile' | 'stage' | 'peek', host?: HTMLElement) {
    const frame = document.createElement('div');
    frame.className = 'media-frame';
    if (!tile.item || tile.missing) {
      frame.classList.add('media-missing');
      frame.textContent = tile.item
        ? ctx!.translate('media.tile.unavailable')
        : noEntry();
      return frame;
    }
    const box = document.createElement('div');
    box.className = 'media-box';
    frame.append(box);
    if (kind() === 'image') {
      const image = document.createElement('img');
      image.alt = use === 'peek' ? '' : name(tile);
      image.loading = 'lazy';
      image.decoding = 'async';
      image.style.objectFit = use === 'tile' && ctx!.options.fit === 'cover' ? 'cover' : 'contain';
      image.style.imageRendering = ctx!.options.smooth === false ? 'pixelated' : 'auto';
      image.onload = () => {
        sites
          .get(frame)
          ?.setPicture(
            image.naturalWidth,
            image.naturalHeight,
            pictureFit(use === 'tile' ? 'tile' : 'stage'),
          );
        if (learned(tile, image.naturalWidth, image.naturalHeight)) reflow();
      };
      image.src = source(tile);
      // A file that is missing or cannot be decoded says so instead of a broken image.
      image.onerror = () => {
        if (!image.getAttribute('src')) return;
        releaseSite(frame);
        frame.classList.add('media-missing');
        frame.textContent = ctx!.translate('media.tile.unavailable');
      };
      box.classList.add('media-checker');
      box.append(image);
      attachSite(tile, frame, use === 'tile' ? 'tile' : use === 'peek' ? 'peek' : 'stage');
      return frame;
    }
    framed.set(frame, tile);
    // The frame joins its tile or slide before its play button decides whether it is a tab stop.
    host?.append(frame);
    if (use === 'peek') {
      if (kind() === 'video') box.append(posterImage(tile, frame));
      else {
        const icon = document.createElement('span');
        icon.className = 'media-icon';
        icons.set(icon, playIcon(icon));
        box.append(icon);
      }
    } else {
      placeholder(tile, frame);
      if (kind() === 'video') watched.observe(frame);
    }
    attachSite(tile, frame, use === 'tile' ? 'tile' : use === 'peek' ? 'peek' : 'stage');
    return frame;
  }
  // Without the grid's run headers, Coverflow names each file's run with its caption.
  function withRun(tile: Tile) {
    const text = name(tile),
      run = tile.entry.runName;
    return ctx!.panel.settings?.mediaAcross === 'steps' || !tile.item || text === run
      ? text
      : ctx!.translate('media.tile.runCaption', { run, caption: text });
  }
  function label(tile: Tile) {
    const caption = document.createElement('div'),
      text = tile.item ? name(tile) : tile.entry.runName;
    caption.className = 'media-caption';
    caption.textContent = text;
    caption.title = text;
    return caption;
  }
  /**
   * A tile's caption line: its caption, and the status of its extensions, a warning icon shown
   * only while one the file's data asks for cannot show.
   */
  function captionLine(tile: Tile, frame: HTMLElement, caption = label(tile)) {
    const status = sites.get(frame)?.status;
    if (!status) return caption;
    const line = document.createElement('div');
    line.className = 'media-caption-line';
    line.append(caption, status);
    captionLines.set(frame, line);
    placeCaption(frame);
    return line;
  }
  function tileName(tile: Tile, named = false) {
    return tile.item
      ? ctx!.translate('media.tile.name', {
          name: named ? withRun(tile) : name(tile),
          step: tile.entry.step!,
          index: tile.index + 1,
          count: tile.files,
        })
      : tile.entry.runName +
          ', ' +
          noEntry();
  }
  // A tile with a player keeps it while the grid rebuilds its rows, as when the panel expands
  // or new data arrive: the frame moves to the file's new cell in the same pass, so the media
  // plays on. Frames that no cell takes are released when the pass ends.
  const moving = new Map<string, HTMLElement>();
  const tileKey = (tile: Tile) =>
    [tile.entry.run, tile.entry.step, tile.index, tile.item!.path].join('\0');
  function mountTile(index: number, cell: HTMLElement, width: number) {
    const tile = tiles[index],
      key = tile.item && tileKey(tile),
      kept = key && moving.get(key);
    cell.classList.add('media-tile');
    cell.setAttribute('aria-label', tileName(tile));
    let view: HTMLElement;
    if (kept) {
      moving.delete(key);
      framed.set(kept, tile);
      cell.append(kept);
      view = kept;
    } else {
      view = frame(tile, 'tile', cell);
      if (!view.isConnected) cell.append(view);
    }
    view.style.height = frameHeight(index, width) + 'px';
    cell.append(captionLine(tile, view));
  }
  function unmountTile(cell: HTMLElement) {
    const view = cell.querySelector<HTMLElement>('.media-frame'),
      tile = view && framed.get(view);
    if (tile && view.querySelector('audio,video')) {
      view.remove();
      moving.set(tileKey(tile), view);
    }
    release(cell);
  }
  function releaseMoving() {
    for (const view of moving.values()) release(view);
    moving.clear();
  }
  /** The first tile playing media, which a new column count keeps in view. */
  function playingTile() {
    for (const [index, cell] of grid!.cells) {
      const media = cell.querySelector<HTMLMediaElement>('audio,video');
      if (media && !media.paused) return index;
    }
  }
  // Releases players, posters, icons and image downloads inside an element leaving the view
  // (or the frame itself); the caches serve them again.
  function release(element: HTMLElement) {
    const frames = element.matches('.media-frame')
      ? [element]
      : element.querySelectorAll<HTMLElement>('.media-frame');
    for (const frame of frames) {
      releaseSite(frame);
      watched.unobserve(frame);
      posterView.unobserve(frame);
      posterLoads.get(frame)?.abort();
      posterLoads.delete(frame);
      onScreen.delete(frame);
    }
    for (const media of element.querySelectorAll<HTMLMediaElement>('audio,video')) detach(media);
    for (const icon of element.querySelectorAll('.media-play,.media-icon,.media-download'))
      releaseIcon(icon);
    for (const image of element.querySelectorAll('img')) image.removeAttribute('src');
  }
  // Coverflow's items. When a run logged several files at the step, the items are one run's
  // files and the tabs below choose the run; otherwise the items are the runs. Across steps,
  // the items are the run's files at every step, and the panel's Run chooses the run. A view
  // keeps the run (or, across steps, the file) it shows and one position among a run's
  // files, which every run shows (its last file when it has fewer).
  const across = () => (ctx!.panel.settings?.mediaAcross === 'steps' ? 'steps' : 'runs');
  const runKey = (tile: Tile) => tile.entry.run;
  const fileKey = (tile: Tile) => tile.entry.step + ':' + tile.index;
  function sync(view: Flow) {
    view.tabs = across() === 'runs' && groups.some((group) => group.length > 1);
    if (view.tabs) {
      let tab = groups.findIndex((group) => runKey(group[0]) === view.key);
      if (tab < 0) tab = Math.min(view.tab, groups.length - 1);
      view.tab = tab;
      view.key = runKey(groups[tab][0]);
      view.items = groups[tab];
    } else view.items = across() === 'steps' ? tiles : groups.map((group) => group[0]);
  }
  /** The item a view shows, or `fallback` when its run or file is gone. */
  function shownIndex(view: Flow, fallback: number) {
    if (view.tabs) return Math.min(view.position, view.items.length - 1);
    const key = across() === 'steps' ? fileKey : runKey,
      index = view.items.findIndex((tile) => key(tile) === view.key);
    return index >= 0 ? index : fallback;
  }
  function show(made: Carousel, view: Flow, refresh: boolean) {
    sync(view);
    made.set(view.items.length, shownIndex(view, made.index), refresh);
  }
  const runName = (entry: MediaEntry) => entry.runName || entry.run.split('/').at(-1)!;
  const views = new Map<Carousel, Flow>();
  function carouselOf(host: HTMLElement, view: Flow) {
    const made: Carousel = new Carousel(
      host,
      {
        stage: (index, slide) => {
          const tile = view.items[index],
            footer = document.createElement('div'),
            caption = label(tile);
          slide.classList.add('media-stage');
          const shown = frame(tile, 'stage', slide);
          if (!shown.isConnected) slide.append(shown);
          // Without run tabs, the caption names the run.
          if (!view.tabs && tile.item) caption.textContent = caption.title = withRun(tile);
          footer.className = 'media-footer';
          footer.append(captionLine(tile, shown, caption));
          slide.append(footer);
        },
        release: (_, slide) => release(slide),
        peek: (index, peek) => peek.append(frame(view.items[index], 'peek')),
        unpeek: (_, peek) => release(peek),
        // A Coverflow item keeps its player through new data that leave its file as it was,
        // as when other runs of a live view log new media.
        key: (index) => stageKey(view, view.items[index]),
        name: (index) => tileName(view.items[index], true),
        aspect: (index) => itemAspect(view.items, index),
        change: (index) => {
          // Moving pauses the current media.
          pausePlayers(owner);
          const tile = view.items[index];
          if (view.tabs) view.position = index;
          else view.key = across() === 'steps' ? fileKey(tile) : runKey(tile);
        },
        tabs: {
          count: () => (view.tabs ? groups.length : 0),
          selected: () => view.tab,
          name: (index) => runName(groups[index][0].entry),
          fill: (index, chip) => {
            const entry = groups[index][0].entry,
              swatch = document.createElement('span'),
              text = document.createElement('span');
            swatch.className = 'cell-swatch';
            swatch.style.background = color(entry.run, ctx!.colors, ctx!.dark);
            text.className = 'cell-name';
            text.textContent = runName(entry);
            chip.append(swatch, text);
          },
          select: (index) => {
            pausePlayers(owner);
            view.key = runKey(groups[index][0]);
            show(made, view, true);
            if (view === flow) announceRun(view.key);
          },
        },
      },
      {
        label: ctx!.panel.title || ctx!.panel.metric,
        carousel: ctx!.translate('panel.coverflow.role'),
        slide: ctx!.translate('panel.coverflow.slide'),
        previous: ctx!.translate('panel.coverflow.previous'),
        next: ctx!.translate('panel.coverflow.next'),
        position: (index, count) => ctx!.translate('panel.coverflow.position', { index, count }),
      },
      { chipWidth: 160, footer: footerHeight, icon: chevronIcon },
    );
    views.set(made, view);
    return made;
  }
  /** What a Coverflow item shows: its file and caption, the companion data and the settings. */
  function stageKey(view: Flow, tile: Tile | undefined) {
    if (!tile) return '';
    const { entry } = tile;
    return JSON.stringify([
      looks,
      view.tabs,
      entry.run,
      entry.runName,
      entry.metric,
      entry.step,
      tile.index,
      tile.files,
      tile.item ?? null,
      !!tile.missing,
      companionOf(tile) ?? null,
      // An item without a file names the position it has none at.
      tile.item ? null : (ctx!.data.x ?? null),
    ]);
  }
  function dropCarousel(made: Carousel) {
    made.destroy();
    views.delete(made);
  }
  // Quick Look: Enter on a tile opens a full-screen Coverflow at that file; Escape closes it
  // and returns focus to the file last shown.
  function quickLook(index: number) {
    const dialog = document.createElement('dialog'),
      close = document.createElement('button'),
      closeLabel = ctx!.translate('common.action.close'),
      tile = tiles[index],
      view: Flow = {
        ...newFlow(),
        key: across() === 'steps' ? fileKey(tile) : runKey(tile),
        position: tile.index,
      };
    dialog.className = 'media-quicklook';
    dialog.setAttribute('aria-label', ctx!.panel.title || ctx!.panel.metric);
    close.type = 'button';
    close.className = 'media-quicklook-close bx--btn bx--btn--ghost';
    close.textContent = closeLabel;
    close.onclick = () => dialog.close();
    dialog.append(close);
    element.append(dialog);
    const look = carouselOf(dialog, view);
    dialog.showModal();
    show(look, view, false);
    look.current.focus();
    dialog.addEventListener('close', () => {
      const shown = view.items[look.index];
      dropCarousel(look);
      dialog.remove();
      grid?.focusTile(shown ? tiles.indexOf(shown) : index);
    });
  }
  async function table(entries: MediaEntry[], signal: AbortSignal) {
    const select = document.createElement('select');
    select.className = 'bx--select-input';
    select.setAttribute('aria-label', ctx!.translate('media.panel.select'));
    for (const [i, item] of entries.entries()) {
      const option = document.createElement('option');
      option.value = String(i);
      option.textContent = ctx!.translate('media.panel.option', {
        run: item.runName || item.run.split('/').at(-1)!,
        step: item.step!,
      });
      select.append(option);
    }
    const content = document.createElement('div');
    content.className = 'media-content';
    element.append(select, content);
    const show = async () => {
      const entry = entries[Number(select.value)];
      content.replaceChildren();
      try {
        const response = await fetch(preview(entry, entry.value.path), { signal });
        const data = await response.json();
        if (!response.ok) throw Error(data.error);
        if (signal.aborted) return;
        const table = document.createElement('table');
        table.className = 'bx--data-table bx--data-table--compact';
        const head = document.createElement('tr');
        for (const name of data.columns) {
          const th = document.createElement('th');
          th.textContent = String(name);
          head.append(th);
        }
        table.append(head);
        for (const row of data.data) {
          const tr = document.createElement('tr');
          for (const value of row) {
            const td = document.createElement('td');
            td.textContent = typeof value === 'object' ? JSON.stringify(value) : String(value);
            tr.append(td);
          }
          table.append(tr);
        }
        content.append(table);
        if (data.truncated)
          content.append(document.createTextNode(ctx!.translate('media.panel.tableTruncated')));
      } catch (e) {
        if (!signal.aborted) content.textContent = (e as Error).message;
      }
    };
    select.onchange = () => void show();
    await show();
  }
  return {
    async update(next: PanelContext) {
      ctx = next;
      const entries = next.data.entries || [];
      if (next.panel.plugin === 'table') {
        controller?.abort();
        controller = new AbortController();
        element.replaceChildren();
        element.style.overflow = 'auto';
        const logged = entries.filter((entry) => entry.value);
        if (!logged.length) element.textContent = next.translate('media.panel.empty');
        else await table(logged, controller.signal);
        return;
      }
      groups = entries.map((entry) => {
        const items: (MediaItem | undefined)[] = entry.value ? mediaItems(entry.value) : [],
          missing = new Set(entry.missing);
        if (!items.length) items.push(undefined);
        return items.map((item, index) => ({
          entry,
          item,
          index,
          files: items.length,
          ...(item && missing.has(item.path) ? { missing: true } : {}),
        }));
      });
      tiles = groups.flat();
      // Extensions may show where items' data ask for one or the panel turns one on.
      extensionsShown =
        !!extensions &&
        (tiles.some((tile) => !!companionOf(tile)) ||
          (extensions.has(point) &&
            Object.values(next.panel.settings?.extensions || {}).some(Boolean)));
      // New content rebuilds the items in view (the browser cache serves their files); a new
      // size or panel width only lays them out again.
      looks = JSON.stringify([
        next.options,
        next.locale,
        next.dark,
        next.panel.settings?.mediaAcross,
        next.data.xAxis,
        extensionsShown,
      ]);
      const content = JSON.stringify([entries, looks, next.data.x]),
        rebuild = content !== shown;
      shown = content;

      if (next.panel.settings?.layout === 'coverflow') {
        grid?.destroy();
        grid = undefined;
        releaseMoving();
        if (!carousel) {
          element.replaceChildren();
          carousel = carouselOf(element, flow);
        }
        // The view's run, file and position are kept while data change.
        for (const [made, view] of views) show(made, view, rebuild);
        announceRun(flow.tabs ? flow.key : undefined);
        return;
      }
      announceRun(undefined);
      if (carousel) dropCarousel(carousel);
      carousel = undefined;
      // Quick Look follows new data too.
      for (const [made, view] of views) show(made, view, rebuild);
      // A run's tiles follow a header when several runs each show several files.
      const grouped =
        new Set(entries.map((entry) => entry.run)).size > 1 && tiles.some((tile) => tile.files > 1);
      if (!grid) {
        element.replaceChildren();
        grid = new TileGrid(
          element,
          {
            mount: (index, cell, width) => mountTile(index, cell, width),
            unmount: (_, cell) => unmountTile(cell),
            settled: releaseMoving,
            anchor: playingTile,
            header: (row, cell) => {
              const run = tiles[row.start].entry,
                swatch = document.createElement('span'),
                title = document.createElement('span'),
                count = document.createElement('span');
              cell.className = 'media-header';
              swatch.className = 'cell-swatch';
              swatch.style.background = color(run.run, ctx!.colors, ctx!.dark);
              title.className = 'cell-name';
              title.textContent = run.runName;
              count.className = 'cell-members';
              count.textContent = ctx!.translate('media.tile.runItems', {
                count: tiles[row.start].files,
              });
              cell.append(swatch, title, count);
            },
            key: (event, index) => {
              if (event.key === 'Enter' && tiles[index].item) {
                quickLook(index);
                return true;
              }
              const cell = grid!.cells.get(index)!,
                media = cell.querySelector<HTMLMediaElement>('audio,video');
              // M unmutes or mutes the tile's player.
              if (event.key === 'm' && media) {
                media.muted = !media.muted;
                return true;
              }
              if (event.key !== ' ' || kind() === 'image' || tiles[index].missing) return false;
              if (media) {
                if (media.paused) void media.play();
                else media.pause();
              } else startPlayer(tiles[index], cell.querySelector<HTMLElement>('.media-frame')!);
              return true;
            },
          },
          next.panel.title || next.panel.metric,
        );
        grid.scroller.classList.add('media-grid');
      }
      grid.label = next.panel.title || next.panel.metric;
      gridLayout = {
        count: tiles.length,
        size: next.panel.settings?.itemSize ?? panelLimits.itemSize.media,
        cap: tileCap,
        height: (index, width) =>
          frameHeight(index, width) +
          (tiles[index]?.item && extendedItems.has(contentKey(tiles[index])) ? 0 : captionHeight),
        // Where extensions may show, tiles keep their layout and caption within the panel's
        // height.
        fitHeight: extensionsShown,
        ...(grouped ? { group: (index: number) => tiles[index].entry.run, headerHeight } : {}),
      };
      layoutGrid(rebuild);
    },
    resize() {},
    destroy() {
      controller?.abort();
      exporting?.abort();
      stopWatching?.();
      cancelAnimationFrame(reflowFrame);
      visibility.disconnect();
      watched.disconnect();
      posterView.disconnect();
      for (const load of posterLoads.values()) load.abort();
      document.removeEventListener('visibilitychange', resume);
      detachPlayers(owner);
      grid?.destroy();
      for (const made of [...views.keys()]) dropCarousel(made);
      for (const icon of [...icons.keys()]) releaseIcon(icon);
      element.replaceChildren();
      element.style.removeProperty('overflow');
    },
  };
}
