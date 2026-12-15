import { writable } from 'svelte/store';
import { pluginModule } from '../plugins/registry';
import { pluginLocalizer, type Localize } from '../plugins/catalogs';
import { warningIcon } from '../plugins/icons';
import { resolveOptions, type OptionValue } from '../../../backend/src/plugin-options';
import { companionDeclarations } from '../../../backend/src/media-items';
import type { Translator } from '../i18n';
import type { ChartData, PlotSettings, Plugin } from '../types';
import {
  activeSlots,
  compositeAspect,
  extensionStates,
  fitPicture,
  placeSlots,
  slotKey,
  type Edge,
  type ExtensionState,
  type Rect,
} from './layout';

// Panel extensions (docs/reference/panel-extensions.md). A panel renderer gets one
// ExtensionHost; through its `api` (the `extensions` argument of `create`) the renderer mounts
// sites: places where extensions draw over and under its content and fill slots beside it. The
// host decides which extensions show at a site from the panel's settings and the item's
// companion data, loads their modules, lays the content and the slots out, and drives each
// instance's lifecycle. The randl host does the same for the `panel` point of every panel.

/** Every installed plugin, panels and extensions; the app keeps it current. */
export const installedPlugins = writable<readonly Plugin[]>([]);
let plugins: readonly Plugin[] = [];
installedPlugins.subscribe((list) => (plugins = list));

/** The extensions, enabled or not, whose manifest targets a panel plugin at a point. */
export function applicableExtensions(list: readonly Plugin[], panel: string, point: string) {
  return list.filter(
    (plugin) =>
      plugin.kind === 'extension' &&
      (plugin.extends || []).some(
        (target) =>
          target.point === point && (target.panels.includes('*') || target.panels.includes(panel)),
      ),
  );
}
const modules = new Map<string, Promise<ExtensionModule>>();
function loadModule(plugin: Plugin) {
  const key = plugin.id + '@' + (plugin.revision || plugin.version);
  let loaded = modules.get(key);
  if (!loaded) {
    loaded = pluginModule(plugin) as Promise<ExtensionModule>;
    modules.set(key, loaded);
    loaded.catch(() => modules.delete(key));
  }
  return loaded;
}
/** Companion files by URL, kept up to a total size. */
const companions = new Map<string, { bytes: number; value: Promise<unknown> }>(),
  companionBudget = 64 * 1024 * 1024;
function loadCompanion(url: string, bytes: number) {
  let hit = companions.get(url);
  if (hit) companions.delete(url);
  else {
    const value = fetch(url).then((response) => {
      if (!response.ok) throw Error(String(response.status));
      return response.json();
    });
    hit = { bytes, value };
    value.catch(() => companions.delete(url));
  }
  companions.set(url, hit);
  let total = 0;
  for (const entry of companions.values()) total += entry.bytes;
  for (const [key, entry] of companions) {
    if (total <= companionBudget || key === url) break;
    companions.delete(key);
    total -= entry.bytes;
  }
  return hit.value;
}

/** What an extension module exports. */
type ExtensionModule = {
  extend?: (host: {
    point: string;
    element: HTMLElement;
    slots: Record<string, HTMLElement>;
    /** A layer under the content, over the same box as `element`. */
    picture: HTMLElement;
    apiVersion: 1;
  }) => ExtensionInstance | Promise<ExtensionInstance>;
};
type ExtensionInstance = {
  update(context: ExtensionContext): void;
  time?(media: MediaTime): void;
  resize(): void;
  destroy(): void;
};
export type MediaTime = { time: number; playing: boolean; rate: number };
/** An item a site shows, as its panel describes it. */
export type SiteItem = {
  run?: string;
  runName?: string;
  metric?: string;
  step?: number | null;
  path?: string;
  sha256?: string;
  width?: number;
  height?: number;
};
/** A companion data file as `/api/media` announces it. */
export type AnnouncedCompanion = {
  path: string;
  bytes: number;
  digest: string;
  extensions?: Record<string, number>;
  error?: 'version' | 'invalid' | 'large';
};
export type ExtensionContext = {
  point: string;
  use: SiteUse;
  item: SiteItem | null;
  /** The extension's own companion data for this item, or null. */
  data: unknown;
  /** The panel's data response, for the `panel` point. */
  chart: ChartData | null;
  panel: { id: string; plugin: string; title?: string };
  options: Record<string, OptionValue>;
  /**
   * The layer's size, the box its content's picture fills, and, while a crop applies, the crop
   * in the picture's own pixels; the picture box then shows that crop. `pictureReplaced` holds
   * while the host hides the media's own picture, so the `picture` layers show in its place.
   */
  geometry: {
    width: number;
    height: number;
    picture: Rect;
    crop: [number, number, number, number] | null;
    pictureReplaced: boolean;
    devicePixelRatio: number;
  };
  dark: boolean;
  theme: ExtensionTheme;
  locale: string;
  translate: Translator;
  localize: Localize;
  /** The element that shows the item: its video while it plays, else its image or poster. */
  media: HTMLVideoElement | HTMLImageElement | null;
  /**
   * Asks the host to lay this item out differently: show only `crop` of the picture
   * (`[x, y, width, height]` in its own pixels; null shows all of it), and give slots sizes of
   * their own, where 0 gives a slot back. The host lays out again and calls `update`.
   */
  layout(request: LayoutRequest): void;
};
export type LayoutRequest = {
  crop?: [number, number, number, number] | null;
  slots?: Record<string, number>;
  /** Scales the picture up with crisp pixels instead of smoothing them. */
  pixelated?: boolean;
  /**
   * Hides the media's own picture, keeping its element, controls and events, so the extension
   * draws the picture in its `picture` layer instead.
   */
  replacePicture?: boolean;
};
/** Whether this browser can show part of a media element with `object-view-box`. */
const cropSupported =
  typeof CSS !== 'undefined' && CSS.supports('object-view-box', 'inset(0px 0px 0px 0px)');
/**
 * randl's design tokens as resolved values for the current theme, so an extension's text and
 * marks match the dashboard: IBM Plex type, Carbon's productive type scale, and its colour
 * tokens.
 */
export type ExtensionTheme = {
  dark: boolean;
  font: { sans: string; mono: string };
  type: Record<
    'label' | 'body' | 'code' | 'heading',
    { size: number; lineHeight: number; weight: number; letterSpacing: number }
  >;
  color: {
    background: string;
    layer: string;
    layerAlt: string;
    border: string;
    borderStrong: string;
    text: string;
    textSecondary: string;
    textInverse: string;
    interactive: string;
    focus: string;
    error: string;
    success: string;
    warning: string;
    info: string;
    overlay: string;
  };
};
/** The theme from the Carbon tokens in effect at an element, with Carbon's own values as fallbacks. */
export function readTheme(element: Element, dark: boolean): ExtensionTheme {
  const style = getComputedStyle(element),
    token = (names: string[], light: string, darkValue: string) =>
      names.map((name) => style.getPropertyValue(name).trim()).find(Boolean) ||
      (dark ? darkValue : light);
  return {
    dark,
    font: {
      sans: "'IBM Plex Sans', 'Helvetica Neue', Arial, sans-serif",
      mono: "'IBM Plex Mono', Menlo, monospace",
    },
    type: {
      label: { size: 12, lineHeight: 16, weight: 400, letterSpacing: 0.32 },
      body: { size: 14, lineHeight: 18, weight: 400, letterSpacing: 0.16 },
      code: { size: 12, lineHeight: 16, weight: 400, letterSpacing: 0.32 },
      heading: { size: 14, lineHeight: 18, weight: 600, letterSpacing: 0.16 },
    },
    color: {
      background: token(['--cds-background', '--cds-ui-background'], '#ffffff', '#161616'),
      layer: token(['--cds-layer-01', '--cds-ui-01'], '#f4f4f4', '#262626'),
      layerAlt: token(['--cds-layer-02', '--cds-ui-02'], '#ffffff', '#393939'),
      border: token(['--cds-border-subtle-01', '--cds-ui-03'], '#e0e0e0', '#393939'),
      borderStrong: token(['--cds-border-strong-01', '--cds-ui-04'], '#8d8d8d', '#6f6f6f'),
      text: token(['--cds-text-primary', '--cds-text-01'], '#161616', '#f4f4f4'),
      textSecondary: token(['--cds-text-secondary', '--cds-text-02'], '#525252', '#c6c6c6'),
      textInverse: token(['--cds-text-inverse', '--cds-inverse-01'], '#ffffff', '#161616'),
      interactive: token(['--cds-interactive-01', '--cds-interactive'], '#0f62fe', '#0f62fe'),
      focus: token(['--cds-focus'], '#0f62fe', '#ffffff'),
      error: token(['--cds-support-error', '--cds-support-01'], '#da1e28', '#fa4d56'),
      success: token(['--cds-support-success', '--cds-support-02'], '#24a148', '#42be65'),
      warning: token(['--cds-support-warning', '--cds-support-03'], '#f1c21b', '#f1c21b'),
      info: token(['--cds-support-info', '--cds-support-04'], '#0043ce', '#4589ff'),
      overlay: token(
        ['--cds-overlay', '--cds-overlay-01'],
        'rgba(22, 22, 22, 0.5)',
        'rgba(22, 22, 22, 0.7)',
      ),
    },
  };
}
export type SiteUse = 'panel' | 'tile' | 'stage' | 'peek';
type HostContext = {
  settings: PlotSettings;
  panel: { id: string; plugin: string; title?: string };
  chart: ChartData | null;
  dark: boolean;
  locale: string;
  translate: Translator;
};
export type SiteOptions = {
  /** Laid out by the site; it gets `position: relative` while extensions are on. */
  container: HTMLElement;
  /** The panel's own content, placed inside the container around the slots. */
  content: HTMLElement;
  item?: SiteItem;
  /** The item's companion data file, when `/api/media` announces one. */
  companion?: AnnouncedCompanion & { url: string };
  use?: SiteUse;
  /** Whether the site keeps a status element for its notices, which the panel places. */
  status?: boolean;
  /** Called when extensions start or stop showing here. */
  onActive?: (active: boolean) => void;
  /** Called when the item's aspect with its crop and slots changes, as a request may change it. */
  onAspect?: (aspect: number | undefined) => void;
};
/** The API a panel renderer receives as `extensions` in `create`. */
export type ExtensionsAPI = {
  /** Whether any enabled extension targets this panel at a point. */
  has(point: string): boolean;
  /**
   * The aspect of content of `aspect` with the slots of the extensions on at an item, for
   * panels that size items before mounting them.
   */
  aspect(point: string, aspect: number, declared?: Record<string, number>): number;
  mount(point: string, options: SiteOptions): Site;
  /**
   * Calls back when the panel's extension choices or placements change, as items' sizes may;
   * returns the function that stops it.
   */
  onChange(callback: () => void): () => void;
};
const noticeKeys = {
  missing: 'extensions.notice.missing',
  disabled: 'extensions.notice.disabled',
  format: 'extensions.notice.format',
} as const;
const dataNotices = {
  version: 'extensions.notice.dataVersion',
  invalid: 'extensions.notice.dataInvalid',
  large: 'extensions.notice.dataLarge',
  load: 'extensions.notice.dataLoad',
} as const;

export class ExtensionHost {
  private context: HostContext | undefined;
  private sites = new Set<Site>();
  private localizers = new Map<string, Localize>();
  private watchers = new Set<() => void>();
  private layoutKey = '';
  readonly api: ExtensionsAPI;
  constructor(readonly plugin: string) {
    this.api = {
      has: (point) =>
        applicableExtensions(plugins, this.plugin, point).some((plugin) => plugin.enabled),
      aspect: (point, aspect, declared) =>
        compositeAspect(aspect, activeSlots(this.states(point, declared), this.placement())),
      mount: (point, options) => {
        // A panel mounts `media.item` or a point of its own that its manifest lists.
        const own = plugins.find((plugin) => plugin.id === this.plugin)?.extensionPoints || [];
        if (point !== 'media.item' && !own.some((name) => point === this.plugin + '.' + name))
          throw Error(`${point} is not an extension point of ${this.plugin}`);
        return this.mount(point, options);
      },
      onChange: (callback) => {
        this.watchers.add(callback);
        return () => this.watchers.delete(callback);
      },
    };
  }
  private changed() {
    const key = JSON.stringify([this.choices(), this.placement(), plugins.length]);
    if (key === this.layoutKey) return;
    this.layoutKey = key;
    for (const watcher of this.watchers) watcher();
  }
  /** Mounts a site; the host itself mounts the `panel` point of every panel. */
  mount(point: string, options: SiteOptions) {
    const site = new Site(this, point, options);
    this.sites.add(site);
    return site;
  }
  /** The panel's resolved settings and environment; the sites follow every change. */
  update(context: HostContext) {
    this.context = context;
    for (const site of this.sites) site.refresh();
    this.changed();
  }
  get environment() {
    return this.context;
  }
  choices(): Record<string, boolean | null> {
    return this.context?.settings.extensions || {};
  }
  /** The edges the viewer chose for slots, by `<extension id>/<slot name>`. */
  placement(): Record<string, Edge> {
    return this.context?.settings.extensionPlacement || {};
  }
  states(point: string, declared?: Record<string, number>): ExtensionState[] {
    const applicable = applicableExtensions(plugins, this.plugin, point);
    return extensionStates(
      applicable.map((plugin) => ({
        id: plugin.id,
        enabled: plugin.enabled,
        formats: plugin.formats,
        slots: plugin.slots,
      })),
      declared,
      this.choices(),
    );
  }
  findPlugin(id: string) {
    return plugins.find((plugin) => plugin.id === id);
  }
  options(plugin: Plugin) {
    return resolveOptions(plugin.settings.options, this.context?.settings.options?.[plugin.id])
      .values;
  }
  async localizer(plugin: Plugin) {
    const locale = this.context?.locale || 'en',
      key = plugin.id + '@' + plugin.revision + ':' + locale;
    let known = this.localizers.get(key);
    if (!known) {
      known = await pluginLocalizer(plugin, locale);
      this.localizers.set(key, known);
    }
    return known;
  }
  forget(site: Site) {
    this.sites.delete(site);
  }
  destroy() {
    for (const site of [...this.sites]) site.destroy();
    this.watchers.clear();
  }
}

/**
 * Inline styles a site sets on a panel's elements, with each element's own inline values, which
 * are put back when the site stops setting them (a panel may set them itself, as for
 * unsmoothed images).
 */
class Overrides {
  private own = new Map<HTMLElement, string[]>();
  constructor(private values: Record<string, string>) {}
  apply(target: HTMLElement) {
    if (this.own.has(target)) return;
    const properties = Object.keys(this.values);
    this.own.set(
      target,
      properties.map((property) => target.style.getPropertyValue(property)),
    );
    for (const property of properties) target.style.setProperty(property, this.values[property]);
  }
  /** Forgets, without putting their values back, the elements the item no longer shows. */
  forget(shown: (target: HTMLElement) => boolean) {
    for (const target of this.own.keys()) if (!shown(target)) this.own.delete(target);
  }
  restore() {
    const properties = Object.keys(this.values);
    for (const [target, own] of this.own)
      properties.forEach((property, index) => {
        if (own[index]) target.style.setProperty(property, own[index]);
        else target.style.removeProperty(property);
      });
    this.own.clear();
  }
}

type Mounted = {
  plugin: Plugin;
  /** What the extension asked of the layout. */
  request?: LayoutRequest;
  /** What the instance was last sent, so an unchanged context is not sent again. */
  sent?: unknown[];
  layer: HTMLElement;
  /** Its layer under the content. */
  picture: HTMLElement;
  /** Its slots' elements, by slot name. */
  slots: Record<string, HTMLElement>;
  instance?: ExtensionInstance;
  localize?: Localize;
  failed?: string;
  /** Whether the instance has had its first update. */
  settled?: boolean;
  ready: Promise<void>;
};
/**
 * One place where extensions show: a panel's plot area (`panel`) or one item of a panel.
 */
export class Site {
  /**
   * A small warning icon, not a control, that shows while an extension the item's data asks
   * for cannot show or its data cannot be read; its title lists why. The panel places it.
   */
  readonly status: HTMLElement | null = null;
  private overlay = document.createElement('div');
  /** The extensions' `picture` layers, under the content over the same box as the overlay. */
  private underlay = document.createElement('div');
  private mounted = new Map<string, Mounted>();
  private states: ExtensionState[] = [];
  private picture: { width: number; height: number } | undefined;
  private fit: 'contain' | 'cover' = 'contain';
  private wasActive = false;
  private media: MediaTime = { time: 0, playing: false, rate: 1 };
  private shown: HTMLVideoElement | HTMLImageElement | null = null;
  /** The crop in effect, as the first extension that asks for one gets it. */
  private crop: [number, number, number, number] | null = null;
  /** Whether an extension asked for crisp pixels when the picture is scaled up. */
  private pixelated = false;
  /** Whether an extension at an item asked to draw the picture in place of the media's. */
  private replacing = false;
  /** Whether the media's own picture is hidden: asked for, with an element that shows it. */
  private replaced = false;
  /** The media elements scaled up with crisp pixels. */
  private renderings = new Overrides({ 'image-rendering': 'pixelated' });
  /** The media elements whose picture is placed far outside their box, which hides it. */
  private positions = new Overrides({ 'object-position': '-100000px -100000px' });
  /** The content, whose own background would hide the `picture` layers under it. */
  private backgrounds = new Overrides({
    'background-color': 'transparent',
    'background-image': 'none',
  });
  private reported: number | undefined;
  /** The aspect to report at the next frame, and that frame. */
  private pending: number | undefined;
  private reportFrame = 0;
  private destroying = false;
  private data: Promise<unknown> | undefined;
  private dataError: keyof typeof dataNotices | undefined;
  private observer: ResizeObserver;
  private releaseIcon = () => {};
  private destroyed = false;
  private laidOut = false;
  /** The pixel ratio extensions draw at, where it is not the display's. */
  private ratio: number | undefined;
  constructor(
    private host: ExtensionHost,
    readonly point: string,
    private options: SiteOptions,
  ) {
    this.overlay.className = 'extension-overlay';
    this.underlay.className = 'extension-underlay';
    if (options.companion?.error) this.dataError = options.companion.error;
    if (options.status && options.use !== 'peek') {
      const status = document.createElement('span');
      status.className = 'extension-status';
      status.setAttribute('role', 'img');
      status.hidden = true;
      this.status = status;
    }
    this.observer = new ResizeObserver(() => {
      this.layout();
      for (const mounted of this.mounted.values()) {
        this.call(mounted, 'resize');
        void this.send(mounted);
      }
    });
    this.observer.observe(options.container);
    this.refresh();
  }
  /**
   * The size of what the content shows and how it fits its box (`object-fit`), so drawing
   * follows its letterboxing or cropping.
   */
  setPicture(width: number, height: number, fit: 'contain' | 'cover' = 'contain') {
    if (!(width > 0 && height > 0)) return;
    if (this.picture?.width === width && this.picture.height === height && this.fit === fit) return;
    this.picture = { width, height };
    this.fit = fit;
    this.present();
    this.layout();
    for (const mounted of this.mounted.values()) void this.send(mounted);
  }
  /**
   * The element that shows the item now, whose picture extensions may draw from (a video, an
   * image or a poster); the crop applies to it.
   */
  setMedia(element: HTMLVideoElement | HTMLImageElement | null) {
    if (element === this.shown) return;
    this.shown = element;
    this.present();
    for (const mounted of this.mounted.values()) {
      mounted.sent = undefined;
      void this.send(mounted);
    }
  }
  /**
   * The size a crop is given in: the item's own size where its panel knows it (a poster may be
   * smaller than the video), else the picture's.
   */
  private cropBasis() {
    const item = this.options.item;
    return item?.width && item?.height ? { width: item.width, height: item.height } : this.picture;
  }
  /**
   * Shows only the crop of the media's picture, through `object-view-box` in percentages,
   * scales it with crisp pixels where asked, and hides it where an extension draws it instead:
   * the picture placed far outside its box leaves the element, its controls and its events.
   */
  private present() {
    const crop = this.crop,
      size = this.cropBasis(),
      targets = new Set<HTMLElement>(
        this.options.content.querySelectorAll<HTMLElement>('video, img'),
      );
    if (this.shown) targets.add(this.shown);
    // Elements the item no longer shows are forgotten.
    const shown = (target: HTMLElement) => target.isConnected || target === this.shown;
    this.renderings.forget(shown);
    this.positions.forget(shown);
    for (const target of targets) {
      if (this.pixelated) this.renderings.apply(target);
      if (this.replacing) this.positions.apply(target);
      if (!crop || !size) target.style.removeProperty('object-view-box');
      else {
        const percent = (value: number, of: number) => (100 * value) / of + '%';
        target.style.setProperty(
          'object-view-box',
          `inset(${percent(crop[1], size.height)} ${percent(size.width - crop[0] - crop[2], size.width)} ` +
            `${percent(size.height - crop[1] - crop[3], size.height)} ${percent(crop[0], size.width)})`,
        );
      }
    }
    if (!this.pixelated) this.renderings.restore();
    if (!this.replacing) this.positions.restore();
    this.replaced = this.replacing && targets.size > 0;
    if (this.replaced) this.backgrounds.apply(this.options.content);
    else this.backgrounds.restore();
  }
  /**
   * Has extensions draw at a pixel ratio of their own, as for composing the item at a larger
   * size than the display's; undefined follows the display again.
   */
  setPixelRatio(ratio: number | undefined) {
    if (ratio === this.ratio) return;
    this.ratio = ratio;
    for (const mounted of this.mounted.values()) void this.send(mounted);
  }
  /**
   * Resolves once every extension here has loaded, had the current context and settled into
   * its layout: the layout stays the same over two frames. Rejects when `signal` aborts.
   */
  async settle(signal?: AbortSignal) {
    const shape = () =>
      JSON.stringify([
        this.geometry(),
        [...this.mounted.values()].map((mounted) => [
          mounted.request,
          Object.values(mounted.slots).map((slot) => [slot.clientWidth, slot.clientHeight]),
        ]),
      ]);
    for (let round = 0; round < 20 && !this.destroyed; round++) {
      const before = shape();
      await Promise.all([...this.mounted.values()].map((mounted) => this.send(mounted)));
      // Frames, or a short wait in a hidden tab, where no frames come.
      for (let wait = 0; wait < 2; wait++)
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) return reject(signal.reason);
          const done = () => {
            signal?.removeEventListener('abort', done);
            resolve();
          };
          signal?.addEventListener('abort', done, { once: true });
          if (document.hidden) setTimeout(done, 50);
          else requestAnimationFrame(done);
        });
      if (signal?.aborted) throw signal.reason;
      if (shape() === before) return;
    }
  }
  /** The item's pixels per CSS pixel of the picture shown, in the crop where one applies. */
  nativeScale() {
    const geometry = this.geometry(),
      source = this.crop ? this.crop[3] : this.picture?.height;
    return source && geometry.picture.height > 0 ? source / geometry.picture.height : 1;
  }
  /** The item's media time; instances that follow time draw the frame it shows. */
  time(media: MediaTime) {
    this.media = media;
    for (const mounted of this.mounted.values()) this.call(mounted, 'time', media);
  }
  /** Re-reads which extensions show and passes the current context to each. */
  refresh() {
    if (this.destroyed) return;
    const env = this.host.environment;
    if (!env) return;
    this.states = this.host.states(this.point, this.options.companion?.extensions);
    const peek = this.options.use === 'peek',
      wanted = this.states.filter(
        ({ state, extension }) =>
          state === 'on' && !(peek && this.host.findPlugin(extension!.id)?.peek === false),
      );
    for (const [id, mounted] of this.mounted)
      if (!wanted.some((item) => item.id === id)) this.unmount(id, mounted);
    for (const { id } of wanted) if (!this.mounted.has(id)) this.mountExtension(id);
    this.layout();
    this.notify();
    for (const mounted of this.mounted.values()) void this.send(mounted);
    if (this.active !== this.wasActive) {
      this.wasActive = this.active;
      this.options.onActive?.(this.active);
    }
  }
  private mountExtension(id: string) {
    const plugin = this.host.findPlugin(id)!,
      layer = document.createElement('div'),
      picture = document.createElement('div');
    for (const [element, parent, name] of [
      [layer, this.overlay, 'extension-layer'],
      [picture, this.underlay, 'extension-picture'],
    ] as const) {
      element.className = name;
      element.dataset.extension = id;
      parent.append(element);
    }
    const slots: Record<string, HTMLElement> = {};
    for (const { name } of plugin.slots || []) {
      const slot = document.createElement('div');
      slot.className = 'extension-slot';
      slot.dataset.extension = id;
      slot.dataset.slot = name;
      this.options.container.append(slot);
      slots[name] = slot;
    }
    const mounted: Mounted = { plugin, layer, picture, slots, ready: Promise.resolve() };
    mounted.ready = (async () => {
      try {
        const [module, localize] = await Promise.all([
          loadModule(plugin),
          this.host.localizer(plugin),
        ]);
        if (typeof module.extend !== 'function') throw Error('The module has no extend export');
        mounted.localize = localize;
        const instance = await module.extend({
          point: this.point,
          element: layer,
          slots,
          picture,
          apiVersion: 1,
        });
        if (
          !instance ||
          !['update', 'resize', 'destroy'].every(
            (key) => typeof (instance as any)[key] === 'function',
          )
        )
          throw Error('extend must return update, resize and destroy');
        if (this.destroyed || this.mounted.get(id) !== mounted) {
          instance.destroy();
          return;
        }
        mounted.instance = instance;
      } catch (error) {
        this.fail(mounted, error);
        if (!this.destroyed) this.layout();
      }
    })();
    this.mounted.set(id, mounted);
    void mounted.ready.then(() => {
      if (mounted.instance) {
        void this.send(mounted);
        this.call(mounted, 'time', this.media);
      }
    });
  }
  private unmount(id: string, mounted: Mounted) {
    this.mounted.delete(id);
    if (mounted.instance) this.call(mounted, 'destroy');
    // Updates still waiting for data find no instance.
    mounted.instance = undefined;
    mounted.layer.remove();
    mounted.picture.remove();
    for (const slot of Object.values(mounted.slots)) slot.remove();
  }
  private call(mounted: Mounted, method: 'time' | 'resize' | 'destroy', value?: MediaTime) {
    if (!mounted.instance) return;
    try {
      if (method === 'time') mounted.instance.time?.(value!);
      else mounted.instance[method]();
    } catch (error) {
      this.fail(mounted, error);
    }
  }
  /**
   * Names an extension's failure in the item's status. A failed extension no longer draws the
   * picture, so the media shows its own again, and the other extensions hear that it does.
   */
  private fail(mounted: Mounted, error: unknown) {
    mounted.failed = (error as Error).message;
    this.notify();
    if (this.destroyed || !mounted.request?.replacePicture) return;
    const replaced = this.replaced;
    this.layout();
    if (this.replaced !== replaced)
      for (const each of this.mounted.values()) if (!each.failed) void this.send(each);
  }
  private async dataFor(id: string) {
    const companion = this.options.companion;
    if (!companion || this.dataError || companion.extensions?.[id] === undefined) return null;
    this.data ??= loadCompanion(companion.url, companion.bytes);
    try {
      const value = (await this.data) as any;
      const declared = companionDeclarations(value);
      if ('error' in declared) {
        this.dataError = declared.error;
        this.notify();
        return null;
      }
      return value.extensions[id].data;
    } catch {
      this.dataError = 'load';
      this.notify();
      return null;
    }
  }
  private async send(mounted: Mounted) {
    const current = () =>
      !this.destroyed && !!mounted.instance && this.mounted.get(mounted.plugin.id) === mounted;
    await mounted.ready;
    if (!current()) return;
    const data = await this.dataFor(mounted.plugin.id),
      env = this.host.environment;
    const instance = mounted.instance;
    if (!env || !instance || !current()) return;
    const options = this.host.options(mounted.plugin),
      geometry = this.geometry(),
      theme = readTheme(mounted.layer, env.dark),
      sent = [
        data,
        env.chart,
        // Its slots' sizes too: a request that resizes only a slot updates the extension.
        JSON.stringify([
          options,
          geometry,
          env.panel,
          theme,
          Object.values(mounted.slots).map((slot) =>
            slot.hidden ? null : [slot.clientWidth, slot.clientHeight],
          ),
        ]),
        this.shown,
        env.locale,
        env.translate,
        mounted.localize,
      ];
    if (mounted.sent?.every((value, index) => value === sent[index])) return;
    mounted.sent = sent;
    try {
      instance.update({
        point: this.point,
        use: this.options.use || 'panel',
        item: this.options.item || null,
        data,
        chart: env.chart,
        panel: env.panel,
        options,
        geometry,
        dark: env.dark,
        theme,
        locale: env.locale,
        translate: env.translate,
        localize: mounted.localize!,
        media: this.shown,
        layout: (request: LayoutRequest) => this.request(mounted, request),
      });
    } catch (error) {
      this.fail(mounted, error);
    }
    if (!mounted.settled) {
      mounted.settled = true;
      this.layout();
    }
  }
  private geometry() {
    const box = { width: this.overlay.clientWidth, height: this.overlay.clientHeight },
      crop = this.crop;
    return {
      ...box,
      picture: fitPicture(
        box,
        crop ? { width: crop[2], height: crop[3] } : this.picture || box,
        this.fit,
      ),
      crop,
      pictureReplaced: this.replaced,
      devicePixelRatio: this.ratio ?? (devicePixelRatio || 1),
    };
  }
  /** Takes an extension's layout request; a changed one lays the item out again. */
  private request(mounted: Mounted, request: LayoutRequest) {
    if (this.mounted.get(mounted.plugin.id) !== mounted) return;
    if (JSON.stringify(request) === JSON.stringify(mounted.request)) return;
    mounted.request = request;
    this.layout();
    for (const each of this.mounted.values()) void this.send(each);
  }
  /** Places the content, the overlay and the slots; nothing moves while no slot is on. */
  layout() {
    if (this.destroyed) return;
    const { container, content } = this.options,
      // Slots of mounted extensions, at the sizes they asked for; size 0 gives a slot back.
      slots = activeSlots(this.states, this.host.placement())
        .flatMap((slot) => {
          const id = slot.id.slice(0, slot.id.indexOf('/')),
            mounted = this.mounted.get(id),
            size = mounted?.request?.slots?.[slot.id.slice(id.length + 1)];
          return mounted ? [{ ...slot, size: typeof size === 'number' ? size : slot.size }] : [];
        })
        .filter((slot) => slot.size > 0),
      active = this.mounted.size > 0;
    // The first mounted extension that asks for a crop gets it, where the browser can crop.
    const asked = [...this.mounted.values()].find((mounted) => mounted.request?.crop)?.request
      ?.crop;
    // A crop applies only once its size is known, so `geometry.crop` never names one not shown.
    const crop =
      active &&
      cropSupported &&
      this.cropBasis() &&
      asked &&
      asked.every(Number.isFinite) &&
      asked[2] > 0 &&
      asked[3] > 0
        ? asked
        : null;
    const pixelated =
      active && [...this.mounted.values()].some((mounted) => mounted.request?.pixelated);
    // The host's own `panel` point shows a panel's content, not one item's picture, and a failed
    // extension draws no picture.
    const replacing =
      active &&
      this.point !== 'panel' &&
      [...this.mounted.values()].some(
        (mounted) => !mounted.failed && mounted.request?.replacePicture,
      );
    if (
      JSON.stringify(crop) !== JSON.stringify(this.crop) ||
      pixelated !== this.pixelated ||
      replacing !== this.replacing
    ) {
      this.crop = crop;
      this.pixelated = pixelated;
      this.replacing = replacing;
      this.present();
    }
    const contentAspect = crop
      ? crop[2] / crop[3]
      : this.picture
        ? this.picture.width / this.picture.height
        : undefined;
    // An extension that asked for a layout gives the item its own aspect, also when it gave
    // every slot back.
    const requested = [...this.mounted.values()].some((mounted) => mounted.request);
    const reported =
      active && contentAspect && (crop || slots.length || requested)
        ? compositeAspect(contentAspect, slots)
        : undefined;
    // Until each mounted extension has had its first update, and so its chance to ask for a
    // layout, the item's aspect is not known: the manifest's slot sizes would report one that
    // its request then changes, and a panel laying its items out anew would follow both.
    const settled = [...this.mounted.values()].every(
      (mounted) => mounted.request || mounted.settled || mounted.failed,
    );
    if (settled) this.report(reported);
    if (!active && !this.laidOut) return;
    if (!active) {
      for (const property of ['position', 'left', 'top', 'width', 'height'])
        content.style.removeProperty(property);
      this.overlay.remove();
      this.underlay.remove();
      this.laidOut = false;
      return;
    }
    const box = { width: container.clientWidth, height: container.clientHeight },
      aspect = slots.length || crop ? contentAspect : undefined,
      placed =
        slots.length || crop
          ? placeSlots(box, slots, aspect)
          : { content: { left: 0, top: 0, ...box }, slots: {} as Record<string, Rect> };
    const set = (element: HTMLElement, rect: Rect) =>
      Object.assign(element.style, {
        position: 'absolute',
        left: rect.left + 'px',
        top: rect.top + 'px',
        width: rect.width + 'px',
        height: rect.height + 'px',
      });
    set(content, placed.content);
    set(this.overlay, placed.content);
    set(this.underlay, placed.content);
    if (!this.overlay.isConnected) container.append(this.overlay);
    // Before the content in the document, so the content paints over it.
    if (!this.underlay.isConnected) container.prepend(this.underlay);
    for (const mounted of this.mounted.values())
      for (const [name, slot] of Object.entries(mounted.slots)) {
        const rect = placed.slots[slotKey(mounted.plugin.id, name)];
        slot.hidden = !rect;
        if (rect) set(slot, rect);
      }
    this.laidOut = true;
  }
  /**
   * Why extensions the item's data asks for do not show: a missing, disabled or unsupported
   * extension, one that failed, or data that cannot be read. Choices are made in the panel's
   * settings, so an extension the panel turned off is not a notice.
   */
  notices(): string[] {
    const env = this.host.environment;
    if (!env) return [];
    const notices = this.states.flatMap(({ id, state, format }) => {
      const failed = this.mounted.get(id)?.failed;
      return state === 'missing' || state === 'disabled' || state === 'format'
        ? [env.translate(noticeKeys[state], { name: id, format: format ?? 0 })]
        : failed
          ? [env.translate('extensions.notice.failed', { name: id, message: failed })]
          : [];
    });
    return this.dataError ? [env.translate(dataNotices[this.dataError]), ...notices] : notices;
  }
  private notify() {
    const status = this.status;
    if (!status || this.destroyed) return;
    const notices = this.notices(),
      text = notices.join('\n');
    status.hidden = !notices.length;
    if (status.title === text) return;
    status.title = text;
    if (notices.length) status.setAttribute('aria-label', notices.join(' '));
    else status.removeAttribute('aria-label');
    if (notices.length && !status.firstChild) this.releaseIcon = warningIcon(status);
  }
  /** Whether any extension is mounted here, as for hiding a video's own full-screen button. */
  get active() {
    return this.mounted.size > 0;
  }
  /**
   * Reports the item's aspect at the next frame, so the requests an extension makes while it
   * settles into its layout (each update may refine the last) reach the panel as one change. A
   * site being destroyed reports at once.
   */
  private report(aspect: number | undefined) {
    this.pending = aspect;
    if (this.destroying) {
      cancelAnimationFrame(this.reportFrame);
      this.reportFrame = 0;
      this.flush();
      return;
    }
    this.reportFrame ||= requestAnimationFrame(() => {
      this.reportFrame = 0;
      if (!this.destroyed) this.flush();
    });
  }
  private flush() {
    if (this.pending === this.reported) return;
    this.reported = this.pending;
    this.options.onAspect?.(this.reported);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroying = true;
    for (const [id, mounted] of this.mounted) this.unmount(id, mounted);
    this.layout();
    this.destroyed = true;
    this.observer.disconnect();
    this.releaseIcon();
    this.status?.remove();
    this.overlay.remove();
    this.underlay.remove();
    this.host.forget(this);
  }
}
