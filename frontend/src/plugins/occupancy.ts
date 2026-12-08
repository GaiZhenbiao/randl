// GPU occupancy timeline (docs/guides/planning.md): one row per GPU, grouped by
// host, with bars for the runs that held each GPU, the running ones up to now and on to their
// estimated end, and the planned runs queued after them. The timeline scrolls horizontally;
// Ctrl+wheel, a pinch or the zoom buttons change its scale, and a bar opens its run or plan.
import type { OpenTarget, PanelContext, Renderer } from '../types';
import { color } from '../run-colors';

type Bar = {
  id: string;
  run: string | null;
  plan: string | null;
  name: string;
  host: string;
  slot: string;
  gpus: number[] | null;
  /** A plan claimed for these GPUs, its run not started yet. */
  claimed?: boolean;
  count: number | null;
  start: number;
  end: number;
  kind: 'past' | 'running' | 'remaining' | 'planned';
  state: string;
  verdict: string | null;
  estimated: boolean;
  unknownLength: boolean;
  /** Where an estimated end comes from (backend occupancy.ts). */
  basis?: 'progress' | 'estimate' | 'pace' | 'placeholder';
  inferred?: boolean;
  rows: string[];
  lane?: number;
  lanes?: number;
  progress?: number | null;
  budget?: number | null;
  from?: number | null;
  audit?: number | null;
  rate?: number | null;
};
type Host = {
  host: string;
  model: string;
  rows: { key: string; gpu: number | null }[];
  /** GPUs the inventory keeps out of allocation now. */
  reserved?: number[];
  /** When each GPU was kept out of allocation; `to` null: still is (gpu-availability.ts). */
  unavailable?: { gpu: number; from: number; to: number | null }[];
  /** Its GPU rows before GPUs not for plans were hidden (visibleHosts). */
  listed?: number;
};
export type OccupancyData = {
  now: number;
  hosts: Host[];
  bars: Bar[];
  unplaced: { id: string; name: string }[];
  /** Waiting plans no host can run. */
  unfit?: { id: string; name: string; reason: string }[];
};

/** Where an estimated end comes from, as the tooltip says it. */
const basisLabels = {
  progress: 'occupancy.tooltip.basis.progress',
  estimate: 'occupancy.tooltip.basis.estimate',
  pace: 'occupancy.tooltip.basis.pace',
} as const;
const rowHeight = 26,
  hostHeight = 30,
  labelWidth = 148,
  hour = 3600,
  /** Tick spacings, in hours. */
  steps = [1, 2, 3, 6, 12, 24, 48, 168],
  minScale = 0.5,
  maxScale = 600;

/** Rows from top to bottom: each host's header, then its GPU rows. */
export function layout(hosts: Host[]) {
  const rows = new Map<string, number>(),
    headers: { host: Host; top: number }[] = [];
  let top = 0;
  for (const host of hosts) {
    headers.push({ host, top });
    top += hostHeight;
    for (const row of host.rows) {
      rows.set(row.key, top);
      top += rowHeight;
    }
  }
  return { rows, headers, height: top };
}
/**
 * A bar's pieces, inside the rows' 2 px padding. A bar that overlaps nothing is one block per
 * run of adjacent rows it covers. Bars that overlap share their rows' height in lanes: one
 * thin piece per row in the bar's lane, each after the first joined to the one above (`join`,
 * the y where that one ends).
 */
export function pieces(bar: Bar, rows: Map<string, number>) {
  const lanes = Math.max(1, bar.lanes ?? 1),
    lane = Math.min(bar.lane ?? 0, lanes - 1),
    inner = rowHeight - 4,
    thin = inner / lanes,
    tops = bar.rows
      .map((key) => rows.get(key))
      .filter((top): top is number => top !== undefined)
      .sort((a, b) => a - b);
  const blocks: { top: number; height: number; join?: number }[] = [];
  let previous: number | undefined;
  for (const top of tops) {
    const adjacent = previous !== undefined && previous + rowHeight === top,
      last = blocks.at(-1);
    if (lanes === 1 && adjacent && last) last.height += rowHeight;
    else if (lanes === 1) blocks.push({ top: top + 2, height: inner });
    else
      blocks.push({
        top: top + 2 + lane * thin,
        height: thin,
        ...(adjacent && last ? { join: last.top + last.height } : {}),
      });
    previous = top;
  }
  return blocks;
}
/**
 * The hosts and rows to draw. Rows of GPUs not for plans (`reserved`) are hidden unless `all`,
 * except a row a bar (a run, its estimate, a claim or a plan) occupies within `view`, the time
 * range in view, so history on such a GPU never silently disappears. A host left with no rows
 * is hidden. `hidden` counts the GPU rows left out.
 */
export function visibleHosts(data: OccupancyData, all: boolean, view: [number, number]) {
  if (all) return { hosts: data.hosts, hidden: 0 };
  const held = new Set<string>();
  for (const bar of data.bars)
    if (bar.start < view[1] && bar.end > view[0]) for (const row of bar.rows) held.add(row);
  let hidden = 0;
  const hosts = data.hosts
    .map((host) => {
      const reserved = (row: Host['rows'][number]) =>
          row.gpu !== null && !!host.reserved?.includes(row.gpu),
        // A host none of whose GPUs are for plans: its row of runs that logged no GPUs too.
        closed =
          host.rows.some((row) => row.gpu !== null) &&
          host.rows.every((row) => row.gpu === null || reserved(row));
      const rows = host.rows.filter(
        (row) => !(reserved(row) || (closed && row.gpu === null)) || held.has(row.key),
      );
      hidden += host.rows.filter((row) => !rows.includes(row) && row.gpu !== null).length;
      return { ...host, rows, listed: host.rows.filter((row) => row.gpu !== null).length };
    })
    .filter((host) => host.rows.length);
  return { hosts, hidden };
}
/**
 * Where a GPU's unavailable span is drawn, in track pixels: its part within `view` (the pixels
 * in view and around them), so the element stays small at any zoom, rounded to whole pixels.
 * Null when none of it is there.
 */
export function hatchExtent(start: number, end: number, view: [number, number]) {
  const left = Math.round(Math.max(start, view[0])),
    right = Math.round(Math.min(end, view[1]));
  return right > left ? { left, width: right - left } : null;
}
/** Whether this browser shows GPUs not for plans (the timeline's toggle). */
const reservedKey = 'randl.occupancy.showReserved';
function loadShowReserved() {
  try {
    return localStorage.getItem(reservedKey) === '1';
  } catch {
    return false;
  }
}
function saveShowReserved(value: boolean) {
  try {
    if (value) localStorage.setItem(reservedKey, '1');
    else localStorage.removeItem(reservedKey);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
}
/** The time span shown: from the first bar (or a day before now) to a day past the last. */
export function span(data: OccupancyData) {
  const starts = data.bars.map((bar) => bar.start),
    ends = data.bars.map((bar) => bar.end);
  return {
    from: Math.min(data.now - 24 * hour, ...starts),
    to: Math.max(data.now + 24 * hour, ...ends) + 6 * hour,
  };
}
/** A name's part before its first `_` (such as v657), for lists of names in one line. */
export function shortName(name: string) {
  return name.split(/[_\s]/)[0];
}
/** The tick spacing (hours) that keeps labels at least 72 px apart at `scale` px per hour. */
export function tickStep(scale: number) {
  return steps.find((step) => step * scale >= 72) ?? steps.at(-1)!;
}

export function create({
  element,
  onOpen,
}: {
  element: HTMLElement;
  onOpen?: (target: OpenTarget) => void;
}): Renderer {
  element.classList.add('occupancy');
  element.innerHTML = '';
  const toolbar = document.createElement('div'),
    legend = document.createElement('div'),
    controls = document.createElement('div'),
    scroller = document.createElement('div'),
    content = document.createElement('div'),
    header = document.createElement('div'),
    corner = document.createElement('div'),
    axis = document.createElement('div'),
    body = document.createElement('div'),
    labels = document.createElement('div'),
    track = document.createElement('div'),
    tooltip = document.createElement('div'),
    note = document.createElement('p');
  toolbar.className = 'occupancy-toolbar';
  legend.className = 'occupancy-legend';
  controls.className = 'occupancy-controls';
  scroller.className = 'occupancy-scroll';
  scroller.tabIndex = 0;
  content.className = 'occupancy-content';
  header.className = 'occupancy-header';
  corner.className = 'occupancy-corner';
  axis.className = 'occupancy-axis';
  body.className = 'occupancy-body';
  labels.className = 'occupancy-labels';
  track.className = 'occupancy-track';
  tooltip.className = 'occupancy-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  note.className = 'occupancy-note';
  note.hidden = true;
  header.append(corner, axis);
  body.append(labels, track);
  content.append(header, body);
  scroller.append(content);
  toolbar.append(legend, controls);
  element.append(toolbar, note, scroller, tooltip);

  let ctx: PanelContext | null = null,
    data: OccupancyData | null = null,
    scale = 0,
    from = 0,
    to = 0,
    placed = false,
    frame = 0,
    showReserved = loadShowReserved(),
    // Unavailable spans drawn on the rows shown, placed for the part in view as it scrolls.
    hatches: { item: HTMLElement; from: number; to: number | null; top: number }[] = [];
  const t = (key: string, values?: Record<string, unknown>) =>
    ctx ? ctx.translate(key as any, values as any) : key;
  const x = (time: number) => ((time - from) / hour) * scale;
  const button = (label: string, title: string, action: () => void) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'occupancy-button';
    item.textContent = label;
    item.title = title;
    item.setAttribute('aria-label', title);
    item.addEventListener('click', action);
    return item;
  };
  const zoomOut = button('−', '', () => zoom(1 / 1.5)),
    zoomIn = button('+', '', () => zoom(1.5)),
    toNow = button('', '', () => showNow()),
    // GPUs not for plans: hidden unless shown here, remembered in this browser.
    reservedToggle = button('', '', () => {
      showReserved = !showReserved;
      saveShowReserved(showReserved);
      draw();
    });
  reservedToggle.classList.add('occupancy-reserved-toggle');
  controls.append(reservedToggle, zoomOut, zoomIn, toNow);

  /** Changes the scale around a point of the view (its middle by default). */
  function zoom(factor: number, at = scroller.clientWidth / 2) {
    if (!data) return;
    const offset = Math.max(0, at - labelWidth),
      time = from + ((scroller.scrollLeft + offset) / scale) * hour;
    scale = Math.min(maxScale, Math.max(minScale, scale * factor));
    draw();
    scroller.scrollLeft = x(time) - offset;
  }
  function showNow() {
    if (!data) return;
    const visible = Math.max(0, scroller.clientWidth - labelWidth);
    scroller.scrollLeft = x(data.now) - visible * 0.6;
  }
  /** Fits two days before now and the queue after it, within limits. */
  function fit() {
    if (!data) return;
    const visible = Math.max(200, scroller.clientWidth - labelWidth),
      ahead = Math.max(
        12 * hour,
        ...data.bars.filter((bar) => bar.end > data!.now).map((bar) => bar.end - data!.now),
      ),
      window = 48 * hour + Math.min(ahead, 7 * 24 * hour) + 2 * hour;
    scale = Math.min(maxScale, Math.max(minScale, visible / (window / hour)));
  }

  const dayFormat = () =>
      new Intl.DateTimeFormat(ctx?.locale, { month: 'short', day: 'numeric', weekday: 'short' }),
    timeFormat = () => new Intl.DateTimeFormat(ctx?.locale, { hour: '2-digit', minute: '2-digit' }),
    fullFormat = () =>
      new Intl.DateTimeFormat(ctx?.locale, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    numberFormat = () => new Intl.NumberFormat(ctx?.locale);
  /** A length in its two largest units, such as 1d 4h or 3h 20min. */
  const duration = (seconds: number) => {
    const style = 'narrow' as const,
      units = ['day', 'hour', 'minute'],
      value = Math.max(60, Math.round(seconds / 60) * 60),
      parts = [
        Math.floor(value / 86400),
        Math.floor(value / 3600) % 24,
        Math.floor(value / 60) % 60,
      ],
      first = parts.findIndex((part) => part > 0);
    return new Intl.ListFormat(ctx?.locale, { style, type: 'unit' }).format(
      parts
        .map((part, index) => ({ part, index }))
        .filter(({ part, index }) => index >= first && index < first + 2 && part > 0)
        .map(({ part, index }) =>
          new Intl.NumberFormat(ctx?.locale, {
            style: 'unit',
            unit: units[index],
            unitDisplay: style,
          }).format(part),
        ),
    );
  };

  /** Ticks for the part of the axis in view; redrawn as it scrolls. */
  function drawAxis() {
    frame = 0;
    if (!data) return;
    const step = tickStep(scale) * hour,
      left = from + (scroller.scrollLeft / scale) * hour - step,
      right = left + ((scroller.clientWidth + 2 * labelWidth) / scale) * hour + 2 * step,
      days = dayFormat(),
      times = timeFormat();
    const ticks: HTMLElement[] = [];
    // Ticks fall on local hours: step multiples counted from local midnight.
    const start = new Date(left * 1000);
    start.setMinutes(0, 0, 0);
    if (step >= 24 * hour) start.setHours(0);
    else start.setHours(Math.floor(start.getHours() / (step / hour)) * (step / hour));
    for (let at = start.getTime() / 1000; at <= right;) {
      const date = new Date(at * 1000),
        midnight = date.getHours() === 0,
        tick = document.createElement('span');
      tick.className = 'occupancy-tick' + (midnight ? ' day' : '');
      tick.style.left = x(at) + 'px';
      tick.textContent = midnight || step >= 24 * hour ? days.format(date) : times.format(date);
      ticks.push(tick);
      // Whole days are added on the calendar, so daylight saving changes keep midnight.
      if (step >= 24 * hour) date.setDate(date.getDate() + step / (24 * hour));
      else date.setTime(date.getTime() + step * 1000);
      at = date.getTime() / 1000;
    }
    const now = document.createElement('span');
    now.className = 'occupancy-now-label';
    now.style.left = x(data.now) + 'px';
    now.textContent = t('occupancy.now');
    axis.replaceChildren(...ticks, now);
    placeHatches();
  }
  /**
   * Places each unavailable span on the part of the track in view and a view's width either
   * side. Its tile is fixed in pixels and anchored to the track's origin, so the hatch keeps
   * its size at every zoom and does not crawl as the view moves.
   */
  function placeHatches() {
    if (!data) return;
    const width = scroller.clientWidth,
      view: [number, number] = [
        Math.max(0, scroller.scrollLeft - width),
        Math.min(x(to), scroller.scrollLeft + 2 * width),
      ];
    for (const hatch of hatches) {
      const extent = hatchExtent(x(hatch.from), x(hatch.to ?? to), view);
      hatch.item.hidden = !extent;
      if (!extent) continue;
      hatch.item.style.left = extent.left + 'px';
      hatch.item.style.width = extent.width + 'px';
      hatch.item.style.backgroundPosition = -extent.left + 'px ' + -hatch.top + 'px';
    }
  }

  function describe(bar: Bar) {
    const hosts = data?.hosts.find((host) => host.host === bar.host),
      gpus = bar.gpus?.length
        ? t('occupancy.tooltip.gpus', { host: bar.host, gpus: bar.gpus.join(', ') })
        : t('occupancy.tooltip.gpuCount', {
            host: bar.host,
            count: bar.count ?? 0,
          }),
      times = fullFormat(),
      numbers = numberFormat(),
      lines = [
        bar.name,
        [gpus, hosts?.model, bar.slot].filter(Boolean).join(' · '),
        t(
          bar.kind === 'planned'
            ? bar.unknownLength
              ? 'occupancy.tooltip.plannedUnknown'
              : 'occupancy.tooltip.planned'
            : bar.kind === 'remaining'
              ? 'occupancy.tooltip.remaining'
              : bar.kind === 'running'
                ? 'occupancy.tooltip.running'
                : 'occupancy.tooltip.past',
          {
            start: times.format(new Date(bar.start * 1000)),
            end: times.format(new Date(bar.end * 1000)),
            duration: duration(bar.end - bar.start),
          },
        ),
      ];
    if (bar.progress != null && bar.budget != null)
      lines.push(
        t('occupancy.tooltip.progress', {
          progress: numbers.format(bar.progress),
          budget: numbers.format(bar.budget),
          percent: Math.round(
            (100 * ((bar.progress ?? 0) - (bar.from ?? 0))) /
              Math.max(1, bar.budget - (bar.from ?? 0)),
          ),
        }),
      );
    else if (bar.kind === 'planned' && bar.budget != null)
      lines.push(t('occupancy.tooltip.updates', { updates: numbers.format(bar.budget) }));
    if (bar.estimated && bar.basis && bar.basis !== 'placeholder')
      lines.push(t(basisLabels[bar.basis]));
    if (bar.inferred) lines.push(t('occupancy.tooltip.inferred'));
    // How a past run ended, when it did not simply finish.
    if (bar.kind === 'past' && bar.run && bar.state !== 'finished')
      lines.push(t(('runs.state.' + bar.state) as never));
    // Every other run on these GPUs at the same time.
    const sharing = [
      ...new Set(
        (data?.bars ?? [])
          .filter(
            (other) =>
              (other.run ?? other.id) !== (bar.run ?? bar.id) &&
              other.start < bar.end &&
              other.end > bar.start &&
              other.rows.some((row) => bar.rows.includes(row)),
          )
          .map((other) => shortName(other.name)),
      ),
    ];
    if (sharing.length) lines.push(t('occupancy.tooltip.sharing', { names: sharing.join(', ') }));
    if (bar.audit != null)
      lines.push(t('occupancy.tooltip.audit', { value: numbers.format(bar.audit) }));
    if (bar.verdict && bar.verdict !== 'running')
      lines.push(
        t(bar.verdict === 'adopted' ? 'occupancy.verdict.adopted' : 'occupancy.verdict.rejected'),
      );
    return lines;
  }
  /** A run's colour swatch, as RunName.svelte draws it. */
  function swatch(run: string) {
    const dot = document.createElement('i');
    dot.className = 'occupancy-run-swatch';
    dot.style.background = color(run, ctx?.colors ?? {});
    return dot;
  }
  function showTip(bar: Bar, anchor: DOMRect) {
    tooltip.replaceChildren(
      ...describe(bar).map((line, index) => {
        const item = document.createElement(index ? 'span' : 'strong');
        if (!index && bar.run) item.append(swatch(bar.run));
        item.append(line);
        return item;
      }),
    );
    tooltip.hidden = false;
    // Fixed, so the panel's scrolling edges do not clip it. An ancestor with layout containment
    // (the panel) holds fixed elements, so place it from where 0, 0 lands.
    tooltip.style.left = tooltip.style.top = '0px';
    const origin = tooltip.getBoundingClientRect(),
      width = tooltip.offsetWidth,
      height = tooltip.offsetHeight,
      left = Math.max(4, Math.min(anchor.left, innerWidth - width - 4)),
      below = anchor.bottom + 6,
      top = below + height > innerHeight ? Math.max(4, anchor.top - height - 6) : below;
    tooltip.style.left = left - origin.left + 'px';
    tooltip.style.top = top - origin.top + 'px';
  }
  const hideTip = () => (tooltip.hidden = true);

  function draw() {
    if (!data || !ctx) return;
    hideTip();
    const range = inView(),
      shown = visibleHosts(data, showReserved, range),
      // GPU rows the toggle hides; none: no toggle.
      hideable = showReserved ? visibleHosts(data, false, range).hidden : shown.hidden;
    shownRows = rowKeys(shown.hosts);
    reservedToggle.hidden = !hideable;
    reservedToggle.textContent = showReserved
      ? t('occupancy.reservedHide')
      : t('occupancy.reservedShow', { count: hideable });
    reservedToggle.setAttribute('aria-label', reservedToggle.textContent);
    reservedToggle.title = t('occupancy.reservedHelp');
    const { rows, headers, height } = layout(shown.hosts),
      width = Math.max(0, x(to));
    content.style.width = labelWidth + width + 'px';
    axis.style.width = track.style.width = width + 'px';
    track.style.height = labels.style.height = height + 'px';
    const labelItems: HTMLElement[] = [],
      trackItems: HTMLElement[] = [];
    hatches = [];
    for (const { host, top } of headers) {
      const label = document.createElement('div');
      label.className = 'occupancy-host';
      label.style.top = top + 'px';
      label.style.height = hostHeight + 'px';
      const name = document.createElement('strong');
      name.textContent = host.host;
      const detail = document.createElement('span');
      const known = host.listed ?? host.rows.filter((row) => row.gpu !== null).length;
      detail.textContent = [host.model, known ? t('occupancy.gpus', { count: known }) : '']
        .filter(Boolean)
        .join(' · ');
      label.title = [host.host, detail.textContent].filter(Boolean).join(' · ');
      label.append(name, detail);
      labelItems.push(label);
      const band = document.createElement('div');
      band.className = 'occupancy-band';
      band.style.top = top + 'px';
      band.style.height = hostHeight + 'px';
      trackItems.push(band);
      for (const row of host.rows) {
        const rowTop = rows.get(row.key)!,
          item = document.createElement('div'),
          reserved = row.gpu !== null && !!host.reserved?.includes(row.gpu);
        item.className =
          'occupancy-row-label' +
          (row.gpu === null ? ' unlogged' : '') +
          (reserved ? ' reserved' : '');
        if (reserved) item.title = t('occupancy.reserved');
        item.style.top = rowTop + 'px';
        item.textContent =
          row.gpu === null ? t('occupancy.unlogged') : t('occupancy.gpu', { index: row.gpu });
        if (row.gpu === null) item.title = t('occupancy.unloggedHelp');
        labelItems.push(item);
        const line = document.createElement('div');
        line.className = 'occupancy-row';
        line.style.top = rowTop + 'px';
        trackItems.push(line);
        // The spans the inventory kept this GPU out of allocation.
        for (const period of host.unavailable ?? []) {
          if (period.gpu !== row.gpu || (period.to ?? Infinity) <= from || period.from >= to)
            continue;
          const hatch = document.createElement('div');
          hatch.className = 'occupancy-unavailable';
          hatch.style.top = rowTop + 'px';
          hatch.title = t('occupancy.reserved');
          hatches.push({
            item: hatch,
            from: Math.max(period.from, from),
            to: period.to,
            top: rowTop,
          });
          trackItems.push(hatch);
        }
      }
    }
    // Day boundaries as faint lines across the rows.
    const day = new Date(from * 1000);
    day.setHours(0, 0, 0, 0);
    for (
      day.setDate(day.getDate() + 1);
      day.getTime() / 1000 < to;
      day.setDate(day.getDate() + 1)
    ) {
      const line = document.createElement('div');
      line.className = 'occupancy-day';
      line.style.left = x(day.getTime() / 1000) + 'px';
      trackItems.push(line);
    }
    for (const bar of data.bars) {
      // A run's bars are tinted with its colour; plans keep the planned colour.
      const tint = bar.run ? color(bar.run, ctx.colors ?? {}, ctx.dark) : '';
      for (const block of pieces(bar, rows)) {
        // A run on several GPUs whose rows have lanes: its pieces joined by a spine.
        if (block.join !== undefined) {
          const spine = document.createElement('div');
          spine.className = 'occupancy-spine kind-' + bar.kind;
          if (tint) spine.style.setProperty('--run-color', tint);
          spine.style.left = x(bar.start) + 'px';
          spine.style.top = block.join + 'px';
          spine.style.height = block.top - block.join + 'px';
          trackItems.push(spine);
        }
        const item = document.createElement('button');
        item.type = 'button';
        item.className = [
          'occupancy-bar',
          'kind-' + bar.kind,
          bar.verdict ? 'verdict-' + bar.verdict : '',
          bar.unknownLength ? 'unknown-length' : '',
          bar.claimed ? 'claimed' : '',
        ]
          .filter(Boolean)
          .join(' ');
        // A bar spans its time less a pixel's gap. Too short for a label, it has no padding and
        // thin borders, which would otherwise widen it past its end (a running run's past now);
        // one under the 3 px minimum grows back from its end, so nothing ends after it should.
        const right = x(bar.end) - 1,
          span = right - x(bar.start),
          left = right - Math.max(3, span);
        item.style.left = left + 'px';
        item.style.width = right - left + 'px';
        if (span <= 28) item.classList.add('bare');
        // Thin pieces keep a pixel between lanes.
        item.style.top = block.top + 'px';
        item.style.height = Math.max(3, block.height - ((bar.lanes ?? 1) > 1 ? 1 : 0)) + 'px';
        if ((bar.lanes ?? 1) > 1) item.classList.add('lane');
        if (tint) item.style.setProperty('--run-color', tint);
        item.dataset.id = bar.id;
        // A running run's estimate continues its bar, so only the first part is named. The
        // whole name shows, cut with an ellipsis where the bar ends.
        // A run's bar starts with its colour swatch, as run names do everywhere.
        const label = bar.kind === 'remaining' ? '' : bar.name;
        if (label && span > 28) {
          if (bar.run && span > 40) item.append(swatch(bar.run));
          const text = document.createElement('span');
          text.textContent = label;
          item.append(text);
        }
        item.setAttribute('aria-label', describe(bar).join(', '));
        item.addEventListener('pointerenter', () => showTip(bar, item.getBoundingClientRect()));
        item.addEventListener('pointerleave', hideTip);
        item.addEventListener('focus', () => showTip(bar, item.getBoundingClientRect()));
        item.addEventListener('blur', hideTip);
        item.addEventListener('click', () => {
          if (bar.run) onOpen?.({ run: bar.run });
          else if (bar.plan) onOpen?.({ plan: bar.plan });
        });
        trackItems.push(item);
      }
    }
    const now = document.createElement('div');
    now.className = 'occupancy-now';
    now.style.left = x(data.now) + 'px';
    trackItems.push(now);
    labels.replaceChildren(...labelItems);
    track.replaceChildren(...trackItems);
    drawAxis();
  }
  function drawLegend() {
    const entries: [string, string][] = [
      ['kind-past', 'occupancy.legend.past'],
      ['kind-running', 'occupancy.legend.running'],
      ['kind-remaining', 'occupancy.legend.remaining'],
      ['kind-planned', 'occupancy.legend.planned'],
      // Only while a GPU was kept out of allocation.
      ...(data?.hosts.some((host) => host.unavailable?.length)
        ? ([['occupancy-unavailable', 'occupancy.legend.reserved']] as [string, string][])
        : []),
    ];
    legend.replaceChildren(
      ...entries.map(([kind, key]) => {
        const item = document.createElement('span'),
          swatch = document.createElement('span');
        swatch.className =
          'occupancy-swatch ' + (kind.startsWith('kind-') ? 'occupancy-bar ' : '') + kind;
        item.append(swatch, document.createTextNode(t(key)));
        return item;
      }),
    );
    zoomOut.title = t('occupancy.zoomOut');
    zoomOut.setAttribute('aria-label', zoomOut.title);
    zoomIn.title = t('occupancy.zoomIn');
    zoomIn.setAttribute('aria-label', zoomIn.title);
    toNow.textContent = t('occupancy.showNow');
    toNow.title = t('occupancy.showNow');
    scroller.setAttribute('aria-label', t('occupancy.label'));
    const notes = [
      data?.unplaced.length
        ? t('occupancy.unplaced', {
            count: data.unplaced.length,
            names: data.unplaced.map((run) => shortName(run.name)).join(', '),
          })
        : '',
      data?.unfit?.length
        ? t('occupancy.unfit', {
            count: data.unfit.length,
            names: data.unfit.map((plan) => shortName(plan.name)).join(', '),
          })
        : '',
    ].filter(Boolean);
    note.hidden = !notes.length;
    note.textContent = notes.join(' ');
    note.title = [...(data?.unplaced ?? []), ...(data?.unfit ?? [])]
      .map((item) => item.name)
      .join('\n');
  }

  /** The time range in view: the scrolled part, or before the first layout the default window. */
  function inView(): [number, number] {
    if (!data) return [0, 0];
    const visible = Math.max(0, scroller.clientWidth - labelWidth);
    if (!placed || !scale || !visible) return [data.now - 48 * hour, data.now + 7 * 24 * hour];
    const left = from + (scroller.scrollLeft / scale) * hour;
    return [left, left + (visible / scale) * hour];
  }
  const rowKeys = (hosts: Host[]) =>
    hosts.flatMap((host) => host.rows.map((row) => row.key)).join('\n');
  let shownRows = '',
    settle = 0;
  /** After scrolling settles: draws again when another hidden row's runs came into view. */
  function checkRows() {
    settle = 0;
    if (!data || showReserved) return;
    if (rowKeys(visibleHosts(data, false, inView()).hosts) !== shownRows) {
      const left = scroller.scrollLeft;
      draw();
      scroller.scrollLeft = left;
    }
  }
  const onScroll = () => {
    hideTip();
    if (!frame) frame = requestAnimationFrame(drawAxis);
    clearTimeout(settle);
    settle = window.setTimeout(checkRows, 200);
  };
  // Ctrl+wheel (and touchpad pinches, which arrive as Ctrl+wheel) zoom around the pointer.
  const onWheel = (event: WheelEvent) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    const box = scroller.getBoundingClientRect();
    zoom(Math.exp(-event.deltaY / 200), event.clientX - box.left);
  };
  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('wheel', onWheel, { passive: false });

  return {
    update(next) {
      ctx = next;
      const incoming = next.data as unknown as OccupancyData;
      if (!incoming?.hosts) return;
      data = incoming;
      ({ from, to } = span(data));
      element.classList.toggle('dark', next.dark);
      drawLegend();
      if (!placed && scroller.clientWidth) fit();
      if (!scale) scale = 4;
      draw();
      if (!placed && scroller.clientWidth) {
        placed = true;
        showNow();
        checkRows();
      }
    },
    resize() {
      if (!data) return;
      if (!placed && scroller.clientWidth) {
        fit();
        draw();
        placed = true;
        showNow();
        checkRows();
      } else drawAxis();
    },
    destroy() {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      element.replaceChildren();
    },
  };
}
