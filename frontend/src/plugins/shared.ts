import { zoomBrush } from './zoom-brush';
import { plotInspector, inspectNumber } from './plot-inspector';
import { scrollLegend } from './scroll-legend';
import { groupTitle } from '../ui';
import { color, runTextColor } from '../run-colors';
import {
  stackEdges,
  outlierRange,
  type OutlierOptions,
  smooth,
  smoothingAmount,
  smoothingSource,
  type Point,
  type Smoothing,
} from '../chart-math';
import type { ChartCursor, PanelContext, PlotSettings, Renderer } from '../types';
export type Host = {
  element: HTMLElement;
  echarts: typeof import('echarts/core');
  apiVersion: number;
  onHover?: (ids: string[]) => void;
  onCursor?: (cursor: ChartCursor | null) => void;
  onRange?: (range: { xMin: number; xMax: number } | null) => void;
};
export function legendName(
  ctx: PanelContext,
  series: { id: string; name: string; group?: { field: string; value: unknown } },
  metric: string,
  multiple = false,
) {
  const label = (ctx.panel.settings?.legendTemplate || (multiple ? '{metric} · {run}' : '{run}'))
    .replaceAll(
      '{run}',
      series.group
        ? series.group.field === 'all'
          ? ctx.translate('charts.groups.allRuns')
          : groupTitle(series.group.field, series.group.value, ctx.translate)
        : series.name,
    )
    .replaceAll('{id}', series.id.split('/').at(-1)!)
    .replaceAll('{metric}', metric);
  return !series.group &&
    !ctx.panel.settings?.legendTemplate?.includes('{id}') &&
    ctx.data.series.filter((item) => item.name === series.name).length > 1
    ? label + ' · ' + series.id.split('/').at(-1)
    : label;
}
// Fit automatic X bounds to the data instead of zero. A lone X value is centered.
function fitBound(type: string, min: number, max: number, side: -1 | 1) {
  const value = side < 0 ? min : max;
  if (min !== max) return value;
  if (type === 'log') return side < 0 ? value / 2 : value * 2;
  return value + side * (type === 'time' ? 60000 : Math.abs(value) / 10 || 1);
}
function fitX(type: string, bound: number | null | undefined, side: -1 | 1) {
  return bound ?? (({ min, max }: { min: number; max: number }) => fitBound(type, min, max, side));
}
// The X range the axis will show, used to choose tick labels before rendering.
function xRange(ctx: PanelContext, settings: PlotSettings, type: string) {
  let lo = Infinity,
    hi = -Infinity;
  for (const series of ctx.data.series)
    for (const points of Object.values(series.values))
      for (const [x] of points) {
        if (x < lo) lo = x;
        if (x > hi) hi = x;
      }
  return [settings.xMin ?? fitBound(type, lo, hi, -1), settings.xMax ?? fitBound(type, lo, hi, 1)];
}
export function base(ctx: PanelContext): any {
  const settings = ctx.panel.settings || {},
    text = ctx.dark ? '#c6c6c6' : '#525252',
    grid = ctx.dark ? '#525252' : '#c6c6c6',
    showLegend =
      settings.legend ??
      (ctx.data.series.filter((s) => Object.values(s.values).some((v) => v.length)).length > 1 ||
        (ctx.panel.metrics?.length || 1) > 1),
    axis = settings.xAxis || (ctx.panel.metric.startsWith('system/') ? '_timestamp' : '_step'),
    xType = settings.xScale === 'log' ? 'log' : axis === '_timestamp' ? 'time' : 'value',
    // Counters and seconds use whole-number ticks. Linear axes hide their bound labels
    // unless no whole number falls between the bounds.
    wholeTicks = xType === 'value' && ['_step', '_runtime', '_relative_wall'].includes(axis),
    [xLo, xHi] = xRange(ctx, settings, xType),
    boundLabels = xType === 'log' || (wholeTicks && !(Math.floor(xLo) + 1 < xHi)),
    // Narrow grid cells leave out axis names and tighten the padding.
    compact = !!ctx.cell?.compact;
  return {
    animation: false,
    textStyle: { fontFamily: 'IBM Plex Sans,system-ui,sans-serif', fontSize: 12, color: text },
    backgroundColor: 'transparent',
    grid: {
      left: showLegend && settings.legendPosition === 'left' ? 150 : compact ? 44 : 56,
      right: showLegend && settings.legendPosition === 'right' ? 150 : compact ? 12 : 24,
      top: showLegend && (settings.legendPosition || 'top') === 'top' ? 54 : compact ? 12 : 24,
      bottom: showLegend && settings.legendPosition === 'bottom' ? 68 : compact ? 24 : 48,
      // Long axis labels, such as 7,000,000,000, push the plot inward rather than run past the
      // canvas. ECharts estimates their width, so the bound keeps a few pixels to spare.
      outerBounds: { left: 6, right: 6, top: 0, bottom: 0 },
    },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: ctx.dark ? '#393939' : '#ffffff',
      borderColor: grid,
      textStyle: { color: ctx.dark ? '#f4f4f4' : '#161616', fontSize: 12 },
    },
    legend: {
      show: showLegend,
      type: 'plain',
      ...(settings.legendPosition === 'bottom'
        ? { bottom: 0 }
        : settings.legendPosition === 'left'
          ? { left: 0, top: 24, orient: 'vertical', width: 130 }
          : settings.legendPosition === 'right'
            ? { right: 0, top: 24, orient: 'vertical', width: 130 }
            : { top: 4 }),
      textStyle: { color: text, fontSize: 11, overflow: 'truncate', width: 180 },
      pageTextStyle: { color: text },
    },
    xAxis: {
      type: xType,
      name: compact
        ? ''
        : axis === '_step'
          ? ctx.translate('charts.xAxis.step')
          : axis === '_runtime'
            ? ctx.translate('charts.xAxis.runtime')
            : axis === '_relative_wall'
              ? ctx.translate('charts.xAxis.relativeWall')
              : axis === '_timestamp'
                ? ctx.translate('charts.xAxis.wallTime')
                : axis,
      nameLocation: 'middle',
      nameGap: 26,
      minInterval: wholeTicks ? 1 : undefined,
      min: fitX(xType, settings.xMin, -1),
      max: fitX(xType, settings.xMax, 1),
      axisLabel: {
        color: text,
        fontSize: 11,
        hideOverlap: true,
        // Label the bounds on log axes and when no whole-number tick lies between them.
        showMinLabel: boundLabels ? undefined : false,
        showMaxLabel: boundLabels ? undefined : false,
        formatter:
          xType === 'log'
            ? (value: number) =>
                new Intl.NumberFormat(ctx.locale, { maximumSignificantDigits: 4 }).format(value)
            : undefined,
      },
      nameTextStyle: { color: text, fontSize: 11 },
      axisLine: { lineStyle: { color: grid } },
      splitLine: { show: false },
    },
    yAxis: {
      type: settings.yScale === 'log' ? 'log' : 'value',
      scale: true,
      min: settings.yMin,
      max: settings.yMax,
      axisLabel: { color: text, fontSize: 11, hideOverlap: true },
      axisLine: { onZero: false },
      splitLine: { lineStyle: { color: grid } },
    },
    dataZoom: [
      {
        type: 'inside',
        // Points outside the X range are left out, so the Y axis fits the visible data.
        filterMode: 'filter',
        zoomOnMouseWheel: 'ctrl',
        moveOnMouseWheel: false,
        moveOnMouseMove: 'ctrl',
        preventDefaultMouseMove: false,
      },
    ],
  };
}
// Settings arrive resolved through the workspace, section and panel cascade. `smooth` takes
// each series' own point spacing for the X-aware methods.
export function smoothingFor(ctx: PanelContext) {
  const settings = ctx.panel.settings || {},
    method = (settings.smoothingMethod || 'none') as Smoothing,
    amount = smoothingAmount(method, settings.smoothingValue);
  return { method, amount };
}
/** A hex colour moved toward another by `amount` (0 keeps it); other colours stay as they are. */
export function mixColor(from: string, to: string, amount: number) {
  const parse = (hex: string) => {
    const value = hex.replace('#', '');
    const full = value.length === 3 ? [...value].map((c) => c + c).join('') : value;
    return /^[0-9a-f]{6}$/i.test(full)
      ? [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16))
      : null;
  };
  const a = parse(from),
    b = parse(to);
  if (!a || !b || amount <= 0) return from;
  return (
    '#' +
    a
      .map((channel, index) =>
        Math.round(channel + (b[index] - channel) * Math.min(1, amount))
          .toString(16)
          .padStart(2, '0'),
      )
      .join('')
  );
}
/**
 * How the faint original traces behind smoothed lines are drawn for `count` plotted series:
 * they recede as more runs share the chart, so the smoothed lines stay readable, and lighten
 * toward the background once several overlap.
 */
export function originalStyle(count: number) {
  const n = Math.max(1, count);
  return {
    opacity: Math.min(0.25, Math.max(0.04, 0.25 * Math.sqrt(4 / n))),
    lighten: n <= 4 ? 0 : Math.min(0.5, 0.15 + n / 200),
    width: n > 30 ? 0.75 : 1,
  };
}
export function lines(ctx: PanelContext, area = false): any[] {
  const settings = ctx.panel.settings || {},
    { method, amount } = smoothingFor(ctx),
    metrics = ctx.panel.metrics?.length ? ctx.panel.metrics : [ctx.panel.metric],
    original = originalStyle(ctx.data.series.length * metrics.length),
    background = ctx.dark ? '#161616' : '#ffffff';
  const result: any[] = [];
  for (const series of ctx.data.series)
    for (const [metric, index] of metrics.map((m, i) => [m, i] as const)) {
      // The faint original trace keeps the sampled extrema, so spikes stay visible; the
      // smoothed line and its hover unsmoothed values come from the bucket means when downsampled.
      const raw = series.values[metric] || [],
        source = smoothingSource(series, metric, method, amount),
        fromMeans = method !== 'none' && amount > 0 && Boolean(series.means?.[metric]),
        points = smooth(source, method, amount),
        name = legendName(ctx, series, metric, metrics.length > 1);
      // Original traces sit beneath every smoothed line (z) and recede as runs are added; a
      // hovered or focused run brings its own back.
      if (settings.showOriginal && method !== 'none')
        result.push({
          name,
          randlRunIds: series.runIds || [series.id],
          type: 'line',
          data: raw,
          showSymbol: false,
          z: 1,
          lineStyle: {
            color: mixColor(color(series.id, ctx.colors, ctx.dark), background, original.lighten),
            width: original.width,
            opacity: original.opacity,
          },
          emphasis: {
            lineStyle: {
              color: color(series.id, ctx.colors, ctx.dark),
              opacity: 0.6,
              width: original.width,
            },
          },
          blur: { lineStyle: { opacity: original.opacity / 2 } },
          silent: true,
        });
      const band = (series as any).bands?.[metric] as number[][] | undefined;
      if (band && settings.spread && settings.spread !== 'none') {
        const stack = 'band:' + series.id + ':' + metric;
        result.push(
          {
            randlRunIds: series.runIds || [series.id],
            name,
            type: 'line',
            data: band.map((p) => [p[0], p[1]]),
            stack,
            stackStrategy: 'all',
            showSymbol: false,
            lineStyle: { opacity: 0 },
            areaStyle: { opacity: 0 },
            silent: true,
            tooltip: { show: false },
          },
          {
            randlRunIds: series.runIds || [series.id],
            name,
            type: 'line',
            data: band.map((p) => [p[0], p[2] - p[1]]),
            stack,
            stackStrategy: 'all',
            showSymbol: false,
            lineStyle: { opacity: 0 },
            areaStyle: {
              color: color(series.id, ctx.colors, ctx.dark),
              opacity: ctx.dark ? 0.32 : 0.22,
            },
            silent: true,
            tooltip: { show: false },
          },
        );
      }
      result.push({
        name,
        randlOriginal: method !== 'none' ? source : undefined,
        randlOriginalMean: fromMeans || undefined,
        randlMembers: band,
        randlKey: series.id + ':' + metric,
        randlMetric: metric,
        randlRunIds: series.runIds || [series.id],
        type: 'line',
        data: points,
        z: 2,
        showSymbol: settings.showPoints || points.length === 1,
        ...(points.length === 1 && !settings.showPoints
          ? { symbol: 'circle', symbolSize: 6 }
          : { symbolSize: 4 }),
        lineStyle: { width: settings.lineWidth || 1.5, type: index ? 'dashed' : 'solid' },
        itemStyle: { color: color(series.id, ctx.colors, ctx.dark) },
        // A group's spread is its fill; filling to zero would obscure the lower bound.
        areaStyle:
          area && !(band && settings.spread && settings.spread !== 'none')
            ? { opacity: ctx.dark ? 0.4 : 0.3 }
            : undefined,
        // Hover dims the other runs; the hovered line keeps its width.
        emphasis: { focus: 'series', lineStyle: { width: settings.lineWidth || 1.5 } },
      });
    }
  return result;
}
// Excluding outliers fits only the automatic Y bounds to the bulk of the given values;
// the data stay intact, so clipped marks leave the plot edge and hovering reports their
// values. An explicit Y bound replaces its automatic bound. `bounds: false` is for
// charts without Y bounds of their own.
export function fitOutliers(
  yAxis: any,
  settings: PlotSettings,
  values: Point[][],
  options: OutlierOptions & { bounds?: boolean } = {},
) {
  const { bounds = true, ...rest } = options,
    yMin = bounds ? settings.yMin : null,
    yMax = bounds ? settings.yMax : null;
  if (!settings.excludeOutliers || (yMin != null && yMax != null)) return;
  const range = outlierRange(values, {
    xMin: settings.xMin,
    xMax: settings.xMax,
    log: settings.yScale === 'log',
    lower: settings.outlierLower,
    upper: settings.outlierUpper,
    ...rest,
  });
  if (!range) return;
  const [lo, hi] = range;
  if (yMin == null && (yMax == null || lo < yMax)) yAxis.min = lo;
  if (yMax == null && (yMin == null || hi > yMin)) yAxis.max = hi;
}
// The Y range a built option shows: its explicit or fitted bounds, otherwise the extent of
// its values inside the X range, with stacked series summed and stacks including zero. Grid
// cells with a shared Y range use the union of their charts' extents.
export function optionExtent(option: any, settings: PlotSettings): [number, number] | null {
  const yAxis = option.yAxis,
    log = yAxis.type === 'log';
  if (yAxis.type === 'category') return null;
  let lo = Infinity,
    hi = -Infinity;
  const add = (points: Point[]) => {
    for (const [x, y] of points)
      if (
        Number.isFinite(y) &&
        (!log || y > 0) &&
        (settings.xMin == null || x >= settings.xMin) &&
        (settings.xMax == null || x <= settings.xMax)
      ) {
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
  };
  const stacks = new Map<string, { all: boolean; series: Point[][] }>();
  for (const series of option.series || []) {
    const points = (series.data || []).filter(
      (point: unknown) => Array.isArray(point) && typeof point[1] === 'number',
    ) as Point[];
    if (series.stack === undefined) add(points);
    else {
      const stack = stacks.get(series.stack) || {
        all: series.stackStrategy === 'all',
        series: [],
      };
      stack.series.push(points);
      stacks.set(series.stack, stack);
    }
  }
  for (const { all, series } of stacks.values())
    if (all) {
      // Spread bands: each boundary is the running sum of the stacked values.
      const sums = new Map<number, number>();
      for (const points of series)
        add(
          points.map(([x, y]) => {
            const sum = (sums.get(x) || 0) + y;
            sums.set(x, sum);
            return [x, sum] as Point;
          }),
        );
    } else for (const edges of stackEdges([series])) add(edges);
  if (yAxis.scale === false && !log) [lo, hi] = [Math.min(lo, 0), Math.max(hi, 0)];
  if (typeof yAxis.min === 'number') lo = yAxis.min;
  if (typeof yAxis.max === 'number') hi = yAxis.max;
  return Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi ? [lo, hi] : null;
}
// A line or area chart. Excluding outliers fits the plotted traces (smoothed, plus
// originals when shown); spread bands neither widen nor narrow the range.
export function lineChart(ctx: PanelContext, area = false) {
  const option = base(ctx),
    series = lines(ctx, area);
  fitOutliers(
    option.yAxis,
    ctx.panel.settings || {},
    series.filter((item) => !String(item.stack ?? '').startsWith('band:')).map((item) => item.data),
  );
  return { ...option, series };
}
/**
 * Draws `panel.settings.marks` (host-set reference points, such as the update a finding cites)
 * as dashed vertical lines with an optional label, on charts with a numeric X axis.
 */
export function addMarks(option: any, ctx: PanelContext) {
  const marks = ctx.panel.settings?.marks;
  if (!marks?.length || !option.series?.length) return;
  if (!['value', 'time', 'log'].includes(option.xAxis?.type)) return;
  const ink = ctx.dark ? '#c6c6c6' : '#525252';
  option.series[0] = {
    ...option.series[0],
    markLine: {
      symbol: 'none',
      silent: true,
      animation: false,
      lineStyle: { type: 'dashed', width: 1, color: ink },
      label: { color: ink, fontSize: 11, position: 'end', distance: 2 },
      data: marks.map((mark) => ({
        xAxis: mark.x,
        label: { show: !!mark.label, formatter: mark.label ?? '' },
      })),
    },
  };
}
let overlays = 0;
type Box = { x: number; y: number; width: number; height: number };
// Calls a chart's `rendered` after each ECharts render, before the canvas is painted.
const renderHooks = new WeakMap<HTMLElement, () => void>(),
  lifecycles = new WeakSet<object>();
function onRender(echarts: Host['echarts'], dom: HTMLElement, rendered: () => void) {
  if (!lifecycles.has(echarts.registerUpdateLifecycle)) {
    lifecycles.add(echarts.registerUpdateLifecycle);
    echarts.registerUpdateLifecycle('series:afterupdate', ((_model: unknown, api: any) =>
      renderHooks.get(api.getDom())?.()) as any);
  }
  renderHooks.set(dom, rendered);
}
/**
 * How far past the plot ECharts lets a series draw: its clip widens the plot by half the line
 * width, and points on the edge are drawn whole, with their outline (2 px on hollow points).
 */
function seriesReach(series: any) {
  const line = (series.get(['lineStyle', 'width']) || 0) / 2,
    size = series.get('symbolSize'),
    outline = Math.max(1, series.get(['itemStyle', 'borderWidth']) || 0) / 2;
  return {
    line,
    marks: series.get('showSymbol')
      ? Math.max(line, (typeof size === 'number' ? size : 4) / 2 + outline)
      : line,
  };
}
/** An SVG path from a zrender path's data, or '' for shapes with arcs. */
function svgPath(proxy: any) {
  const n = (value: number) => +value.toFixed(2);
  let d = '',
    supported = true;
  proxy.rebuildPath(
    {
      moveTo: (x: number, y: number) => (d += `M${n(x)} ${n(y)}`),
      lineTo: (x: number, y: number) => (d += `L${n(x)} ${n(y)}`),
      bezierCurveTo: (...p: number[]) => (d += 'C' + p.map(n).join(' ')),
      quadraticCurveTo: (...p: number[]) => (d += 'Q' + p.map(n).join(' ')),
      rect: (x: number, y: number, w: number, h: number) =>
        (d += `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}Z`),
      closePath: () => (d += 'Z'),
      arc: () => (supported = false),
      ellipse: () => (supported = false),
    },
    1,
  );
  return supported ? d : '';
}
export function renderer(
  host: Host,
  build: (ctx: PanelContext) => any,
  highlightLinkedComponents = true,
): Renderer {
  const canvas = document.createElement('div');
  canvas.style.cssText = 'width:100%;height:100%';
  host.element.style.position = 'relative';
  host.element.append(canvas);
  const chart = host.echarts.init(canvas, undefined, {
    renderer: 'canvas',
    devicePixelRatio: Math.min(devicePixelRatio, 2),
  });
  // Counts ECharts renders, so a hover measures the plot and copies its axes only after one.
  let renders = 0;
  onRender(host.echarts, canvas, () => renders++);
  // A hovered run, here or elsewhere (the run list, another chart), is shown over a line chart
  // rather than by ECharts: a veil over the plot and the run's lines on top, in SVG. ECharts'
  // emphasis redraws the whole canvas at device resolution, in every chart, on each change of
  // the hovered run; this redraws none. Other charts keep ECharts' emphasis.
  const svg = 'http://www.w3.org/2000/svg',
    overlay = document.createElementNS(svg, 'svg'),
    overlayId = ++overlays;
  overlay.setAttribute('class', 'chart-linked-overlay');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.display = 'none';
  canvas.after(overlay);
  // The clip and the veil stay; only the lines change as the hovered run does. Both reach as
  // far past the plot as ECharts draws there, so a dimmed run differs from one in focus only
  // in its colour. The axis and split lines are drawn again over the veil, so it dims only the
  // runs.
  const clip = document.createElementNS(svg, 'clipPath'),
    clipRect = document.createElementNS(svg, 'rect'),
    veil = document.createElementNS(svg, 'rect'),
    axes = document.createElementNS(svg, 'g'),
    lines = document.createElementNS(svg, 'g'),
    // A run's points (a lone point, or every point with Show points), drawn whole as ECharts
    // draws them, so outside the lines' clip.
    marks = document.createElementNS(svg, 'g');
  clip.id = 'chart-linked-clip-' + overlayId;
  clip.append(clipRect);
  veil.setAttribute('class', 'chart-linked-veil');
  axes.setAttribute('class', 'chart-linked-axes');
  lines.setAttribute('clip-path', `url(#${clip.id})`);
  overlay.append(clip, veil, axes, lines, marks);
  let overlayIndices: number[] = [],
    overlayFrame = '',
    overlayAxes = -1,
    overlayRender = -1,
    reach = { line: 0, marks: 0 },
    // A path proxy without a context: an element's own may still draw on the chart's canvas.
    axisPath: any,
    plainLines = false;
  // Copies the stroked paths ECharts drew for the axes (axis lines, split lines, ticks) that
  // touch the plot, with their transforms and styles, so they match the canvas exactly. Axes
  // change with the data while the plot keeps its size, so they are copied after each render.
  function drawAxes(rect: Box) {
    if (overlayAxes === renders) return;
    overlayAxes = renders;
    const model = (chart as any).getModel(),
      paths: string[][] = [];
    if (!axisPath) {
      const scratch = new host.echarts.graphic.Rect() as any;
      scratch.createPathProxy();
      axisPath = scratch.path;
    }
    const path = axisPath;
    for (const type of ['xAxis', 'yAxis'])
      model.eachComponent(type, (axis: any) =>
        (chart as any).getViewOfComponentModel(axis)?.group.traverse((el: any) => {
          const style = el.style;
          if (
            !el.buildPath ||
            el.ignore ||
            el.invisible ||
            typeof style?.stroke !== 'string' ||
            style.stroke === 'none' ||
            (style.fill && style.fill !== 'none')
          )
            return;
          path.beginPath();
          el.buildPath(path, el.shape, false);
          const box = path.getBoundingRect(),
            transform = el.getComputedTransform();
          if (transform) box.applyTransform(transform);
          if (
            box.x > rect.x + rect.width ||
            box.x + box.width < rect.x ||
            box.y > rect.y + rect.height ||
            box.y + box.height < rect.y
          )
            return;
          const d = svgPath(path);
          if (d)
            paths.push([
              d,
              style.stroke,
              String(style.lineWidth ?? 1),
              String((style.opacity ?? 1) * (style.strokeOpacity ?? 1)),
              Array.isArray(style.lineDash) ? style.lineDash.join(' ') : '',
              style.lineCap || 'butt',
              transform ? `matrix(${transform.join(' ')})` : '',
              style.strokeNoScale ? 'non-scaling-stroke' : '',
            ]);
        }),
      );
    axes.replaceChildren(
      ...paths.map((values) => {
        const path = document.createElementNS(svg, 'path');
        values.forEach((value, index) => {
          const name = [
            'd',
            'stroke',
            'stroke-width',
            'stroke-opacity',
            'stroke-dasharray',
            'stroke-linecap',
            'transform',
            'vector-effect',
          ][index];
          if (value) path.setAttribute(name, value);
        });
        return path;
      }),
    );
  }
  function drawOverlay(indices: number[]) {
    overlayIndices = indices;
    if (!indices.length) {
      if (overlay.style.display !== 'none') {
        lines.replaceChildren();
        marks.replaceChildren();
        overlay.style.display = 'none';
      }
      return;
    }
    const model = (chart as any).getModel(),
      rect = model.getComponent('grid', 0)?.coordinateSystem?.getRect?.();
    if (!rect) return;
    if (overlayRender !== renders) {
      overlayRender = renders;
      reach = { line: 0, marks: 0 };
      model.eachSeries((series: any) => {
        if (model.isSeriesFiltered(series) || series.coordinateSystem?.type !== 'cartesian2d')
          return;
        const { line, marks } = seriesReach(series);
        reach = { line: Math.max(reach.line, line), marks: Math.max(reach.marks, marks) };
      });
    }
    // The veil covers whatever the series may draw, with a pixel for anti-aliasing; the lines
    // are clipped as ECharts clips them.
    const width = chart.getWidth(),
      height = chart.getHeight(),
      veiled = {
        x: Math.floor(rect.x - reach.marks - 1),
        y: Math.floor(rect.y - reach.marks - 1),
        width: 0,
        height: 0,
      },
      clipped = { x: rect.x - reach.line, y: rect.y - reach.line, width: 0, height: 0 },
      frame = [rect.x, rect.y, rect.width, rect.height, width, height, reach.line, reach.marks];
    veiled.width = Math.ceil(rect.x + rect.width + reach.marks + 1) - veiled.x;
    veiled.height = Math.ceil(rect.y + rect.height + reach.marks + 1) - veiled.y;
    // As in ECharts' grid clip: the width rounds up, and a fractional left edge rounds down.
    clipped.width = Math.ceil(rect.width + reach.line * 2);
    clipped.height = rect.height + reach.line * 2;
    if (clipped.x !== Math.floor(clipped.x)) {
      clipped.x = Math.floor(clipped.x);
      clipped.width++;
    }
    if (overlayFrame !== frame.join(' ')) {
      overlayFrame = frame.join(' ');
      overlay.setAttribute('viewBox', `0 0 ${width} ${height}`);
      overlay.setAttribute('width', String(width));
      overlay.setAttribute('height', String(height));
      for (const [target, box] of [
        [clipRect, clipped],
        [veil, veiled],
      ] as const)
        for (const key of ['x', 'y', 'width', 'height'] as const)
          target.setAttribute(key, String(box[key]));
    }
    drawAxes(veiled);
    let drawn = 0,
      dots = 0;
    for (const index of indices.slice(0, 24)) {
      const series = model.getSeriesByIndex(index);
      if (!series || model.isSeriesFiltered(series) || !series.coordinateSystem) continue;
      const data = series.getData(),
        key = String(series.get('randlKey') ?? series.name),
        system = series.coordinateSystem,
        style = data.getVisual('style') ?? {},
        dims = data.mapDimensionsAll('x').concat(data.mapDimensionsAll('y')),
        count = data.count(),
        // Many points per pixel column keep only their first, lowest, highest and last.
        dense = count > rect.width * 3,
        columns = new Map<number, number[]>();
      let d = '',
        open = false;
      for (let i = 0; i < count; i++) {
        const x = data.get(dims[0], i) as number,
          y = data.get(dims[1], i) as number;
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
          open = false;
          continue;
        }
        const [px, py] = system.dataToPoint([x, y]);
        if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
        if (dense) {
          const key = Math.round(px),
            column = columns.get(key);
          if (column) {
            column[2] = Math.min(column[2], py);
            column[3] = Math.max(column[3], py);
            column[4] = py;
          } else columns.set(key, [px, py, py, py, py]);
          continue;
        }
        d += (open ? 'L' : 'M') + px.toFixed(1) + ' ' + py.toFixed(1);
        open = true;
      }
      if (dense)
        for (const [px, first, low, high, last] of columns.values()) {
          const x = px.toFixed(1);
          d += (d ? 'L' : 'M') + x + ' ' + first.toFixed(1);
          if (high - low > 0.5)
            d += 'L' + x + ' ' + low.toFixed(1) + 'L' + x + ' ' + high.toFixed(1);
          d += 'L' + x + ' ' + last.toFixed(1);
        }
      // The points ECharts drew for this series, copied from its symbols with their style.
      if (series.get('showSymbol'))
        for (let i = 0; i < count; i++) {
          const symbol = data.getItemGraphicEl(i) as any,
            shape = symbol?.childAt?.(0);
          if (!shape || symbol.ignore || symbol.invisible || shape.invisible) continue;
          const size = data.getItemVisual(i, 'symbolSize'),
            radius = (Array.isArray(size) ? Math.max(size[0], size[1]) : Number(size) || 4) / 2,
            dot =
              (marks.children[dots] as SVGCircleElement | undefined) ??
              marks.appendChild(document.createElementNS(svg, 'circle')),
            mark = shape.style ?? {};
          dot.setAttribute('class', 'chart-linked-mark');
          dot.dataset.key = key;
          dot.setAttribute('cx', symbol.x.toFixed(1));
          dot.setAttribute('cy', symbol.y.toFixed(1));
          dot.setAttribute('r', String(radius));
          dot.setAttribute('fill', typeof mark.fill === 'string' ? mark.fill : 'none');
          dot.setAttribute('stroke', typeof mark.stroke === 'string' ? mark.stroke : 'none');
          dot.setAttribute('stroke-width', String(mark.lineWidth ?? 0));
          dots++;
        }
      if (!d) continue;
      const path =
        (lines.children[drawn] as SVGPathElement | undefined) ??
        lines.appendChild(document.createElementNS(svg, 'path'));
      if (path.getAttribute('d') !== d) path.setAttribute('d', d);
      path.setAttribute('class', 'chart-linked-line');
      path.dataset.key = key;
      path.setAttribute('stroke', String(style.stroke ?? style.fill ?? '#0f62fe'));
      path.setAttribute('stroke-width', String(series.get(['lineStyle', 'width']) ?? 1.5));
      // Ends and corners as ECharts draws them, so the line reaches exactly as far.
      path.setAttribute('stroke-linecap', series.get(['lineStyle', 'cap']) || 'butt');
      path.setAttribute('stroke-linejoin', series.get(['lineStyle', 'join']) || 'bevel');
      drawn++;
    }
    while (lines.children.length > drawn) lines.lastChild!.remove();
    while (marks.children.length > dots) marks.lastChild!.remove();
    if (overlay.style.display === 'none') overlay.style.display = '';
  }
  const legend = scrollLegend(
    host.element,
    (name) => chart.dispatchAction({ type: 'legendToggleSelect', name }),
    (ids) => host.onHover?.(ids),
  );
  const selectionKey =
    'randl:legend:' +
    location.pathname +
    location.search +
    ':' +
    (host.element.closest('[data-panel-id]')?.getAttribute('data-panel-id') || 'preview');
  let selectedLegend: Record<string, boolean> = JSON.parse(
      sessionStorage.getItem(selectionKey) || '{}',
    ),
    ready = false,
    inspectHistory = false;
  const inspector = plotInspector(
    host.element,
    canvas,
    chart,
    (cursor) => host.onCursor?.(cursor),
    (ids) => host.onHover?.(ids),
    (key) => {
      const next = key === null ? -1 : seriesKeys.indexOf(key);
      if (next === focusedSeries) return;
      focusedSeries = next;
      if (ready && highlighted.length) applyHighlights(highlighted);
    },
  );
  // History charts with a numeric X axis zoom to a dragged range.
  let zoomable = false;
  const brush = zoomBrush(host.element, canvas, chart as any, {
    enabled: () => ready && zoomable && !!host.onRange,
    onZoom: (range) => host.onRange?.(range),
    onStart: () => inspector.hide(),
  });
  function wheel(event: WheelEvent) {
    if (!event.ctrlKey) event.stopPropagation();
  }
  canvas.addEventListener('wheel', wheel, { capture: true, passive: true });
  chart.on('legendselectchanged', (event: any) => {
    selectedLegend = { ...event.selected };
    legend.selection(selectedLegend);
    inspector.selection(selectedLegend);
    sessionStorage.setItem(selectionKey, JSON.stringify(selectedLegend));
    const keys = Object.keys(sessionStorage).filter((key) => key.startsWith('randl:legend:'));
    for (const key of keys.slice(0, Math.max(0, keys.length - 100)))
      if (key !== selectionKey) sessionStorage.removeItem(key);
  });
  let context: PanelContext | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  // The series the local inspector focuses; it alone is emphasized among its run's series.
  let focusedSeries = -1,
    seriesKeys: string[] = [];
  let seriesRuns: string[][] = [],
    seriesDatumRuns: string[][][] = [],
    seriesTypes: string[] = [],
    highlighted: string[] = [],
    silentSeries: boolean[] = [];
  let localHighlight = false;
  let highlightSignature = '';
  let structureKey: string | undefined;
  const seenFocus = new WeakSet<object>();
  let legendShown = false;
  let legendNames: string[] = [];
  let pendingCursor: ChartCursor | null = null;
  function cursorAxis() {
    return context?.data.snapshot
      ? null
      : context?.panel.settings?.xAxis ||
          (context?.panel.metric.startsWith('system/') ? '_timestamp' : '_step');
  }
  function tooltip(params: any) {
    const prefs = context?.panel.settings || {};
    const root = document.createElement('div'),
      highlightedIds = new Set(highlighted);
    const values = (Array.isArray(params) ? params : [params]).filter(
      (p: any) =>
        !silentSeries[p.seriesIndex] &&
        (!prefs.tooltipOnlyHighlighted ||
          !highlighted.length ||
          (seriesDatumRuns[p.seriesIndex]?.[p.dataIndex] || seriesRuns[p.seriesIndex])?.some((id) =>
            highlightedIds.has(id),
          )),
    );
    const header = document.createElement('div');
    header.textContent =
      cursorAxis() === '_step' && typeof values[0]?.axisValue === 'number'
        ? new Intl.NumberFormat(context?.locale, { maximumFractionDigits: 0 }).format(
            values[0].axisValue,
          )
        : String(values[0]?.axisValueLabel ?? '');
    header.style.marginBottom = '4px';
    root.append(header);
    for (const p of values.slice(0, prefs.tooltipLimit || 10)) {
      const row = document.createElement('div'),
        label = document.createElement('span'),
        value = document.createElement('span');
      row.style.cssText = 'display:flex;gap:16px;justify-content:space-between;max-width:320px';
      label.textContent = String(p.seriesName || p.name || '');
      if (!prefs.tooltipFullNames)
        label.style.cssText =
          'max-width:200px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
      else label.style.cssText = 'max-width:230px;white-space:normal;overflow-wrap:anywhere';
      if (prefs.tooltipColoredNames && typeof p.color === 'string')
        label.style.color = runTextColor(p.color, context!.dark);
      const raw =
        seriesTypes[p.seriesIndex] === 'scatter' && Array.isArray(p.value)
          ? '(' +
            p.value
              .map((value: any) =>
                typeof value === 'number' ? inspectNumber(value, context!.locale) : String(value),
              )
              .join(', ') +
            ')'
          : Array.isArray(p.value)
            ? p.value.at(-1)
            : p.value;
      value.textContent =
        typeof raw === 'number' ? inspectNumber(raw, context!.locale) : String(raw ?? '—');
      value.style.fontVariantNumeric = 'tabular-nums';
      const marker = document.createElement('span');
      marker.style.cssText = 'width:8px;height:8px;flex:0 0 8px;border-radius:50%;margin-top:5px';
      marker.style.background = typeof p.color === 'string' ? p.color : '#8d8d8d';
      row.prepend(marker);
      row.append(label, value);
      root.append(row);
    }
    if (values.length > (prefs.tooltipLimit || 10)) {
      const remaining = document.createElement('div');
      remaining.textContent =
        context?.translate('charts.tooltip.more', {
          count: values.length - (prefs.tooltipLimit || 10),
        }) || '';
      root.append(remaining);
    }
    return root;
  }
  chart.on('mouseover', (event: any) => {
    if (inspectHistory || event.componentType !== 'series') return;
    host.onHover?.(
      seriesDatumRuns[event.seriesIndex]?.[event.dataIndex] || seriesRuns[event.seriesIndex] || [],
    );
  });
  chart.getZr().on('globalout', () => {
    if (inspectHistory) return;
    host.onHover?.([]);
    host.onCursor?.(null);
  });
  chart.on('datazoom', (event: any) => {
    if (!host.onRange || !context) return;
    const e = event.batch?.[0] || event;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (e.start === 0 && e.end === 100) {
        host.onRange?.(null);
        return;
      }
      const [xMin, xMax] =
        (chart as any).getModel().getComponent('xAxis', 0)?.axis.scale.getExtent() || [];
      if (Number.isFinite(xMin) && Number.isFinite(xMax) && xMin < xMax)
        host.onRange?.({ xMin, xMax });
    }, 250);
  });
  let emphasisTimer: ReturnType<typeof setTimeout> | undefined;
  const linkedEmphasisDelay = 120;
  function applyHighlights(list: string[]) {
    // Groups can list tens of thousands of runs, so membership uses a set.
    const ids = new Set(list),
      suppressed =
        !localHighlight && !highlightLinkedComponents && context!.data.metrics.length > 1;
    const datum = suppressed
      ? []
      : seriesDatumRuns.flatMap((data, seriesIndex) =>
          data.flatMap((runs, dataIndex) =>
            runs.some((id) => ids.has(id)) ? [{ seriesIndex, dataIndex }] : [],
          ),
        );
    const seriesIndex = suppressed
      ? []
      : localHighlight && focusedSeries >= 0 && seriesRuns[focusedSeries]?.some((id) => ids.has(id))
        ? [focusedSeries]
        : seriesRuns.flatMap((runs, index) => (runs.some((id) => ids.has(id)) ? [index] : []));
    // A highlight on a line chart is drawn over it (drawOverlay), leaving the canvas.
    if (plainLines && !datum.length) {
      if (highlightSignature) {
        chart.dispatchAction({ type: 'downplay' });
        highlightSignature = '';
      }
      drawOverlay(seriesIndex.filter((index) => !silentSeries[index]));
      return;
    }
    drawOverlay([]);
    const signature =
      datum.length || seriesIndex.length ? JSON.stringify([datum, seriesIndex]) : '';
    if (signature === highlightSignature) return;
    if (highlightSignature) chart.dispatchAction({ type: 'downplay' });
    highlightSignature = signature;
    for (const item of datum) chart.dispatchAction({ type: 'highlight', ...item });
    if (seriesIndex.length) chart.dispatchAction({ type: 'highlight', seriesIndex });
  }

  return {
    update: (ctx) => {
      context = ctx;
      ready = false;
      const option = build(ctx);
      addMarks(option, ctx);
      const transform = ctx.data.recordTransform;
      const focusedComposition =
        ctx.panel.settings?.maxRuns === 'focused' &&
        ctx.data.series.length === 1 &&
        ctx.data.metrics.length > 1 &&
        (transform?.kind === 'align' || (transform?.kind === 'compute' && !!transform.align));
      const cachedFocus = focusedComposition && seenFocus.has(ctx.data.series[0]);
      // Stable slots let an unchanged composition reuse its models when run names
      // change. Explicit builder IDs still take precedence.
      if (focusedComposition)
        for (const [index, series] of (option.series || []).entries())
          series.id ??= 'randl-series:' + index;
      zoomable =
        !ctx.data.snapshot &&
        !ctx.data.entries &&
        ['value', 'time', 'log'].includes(option.xAxis?.type);
      inspectHistory =
        !ctx.data.snapshot &&
        !ctx.data.entries &&
        (option.series || []).some((s: any) => s.type === 'line') &&
        (option.series || []).every((s: any) => s.type === 'line');
      if (option.tooltip) {
        option.tooltip.formatter = tooltip;
        if (inspectHistory) option.tooltip.show = false;
      }
      silentSeries = (option.series || []).map((item: any) => !!item.silent);
      // Plain lines take the overlay; areas and stacks dim their fills by ECharts' emphasis.
      plainLines =
        inspectHistory &&
        (option.series || []).every((item: any) => !item.areaStyle && item.stack === undefined);
      seriesDatumRuns = (option.series || []).map((item: any) => item.randlDatumRunIds || []);
      seriesTypes = (option.series || []).map((item: any) => item.type);
      const focusedKey = seriesKeys[focusedSeries];
      seriesKeys = (option.series || []).map((item: any) =>
        item.silent ? '' : item.randlKey || item.name,
      );
      focusedSeries = focusedKey === undefined ? -1 : seriesKeys.indexOf(focusedKey);
      if (option.legend)
        option.legend.data = (option.series || [])
          .filter((series: any) => !series.silent)
          .map((series: any) => series.name);
      seriesRuns = (option.series || []).map(
        (item: any) =>
          item.randlRunIds ||
          ctx.data.series
            .filter(
              (s) =>
                item.name === s.name ||
                item.name?.startsWith(s.name + ' · ') ||
                item.name?.startsWith(s.name + ' ('),
            )
            .flatMap((s) => (s as any).runIds || [s.id]),
      );
      // Runs still streaming in keep their legend entry, so the legend does not grow.
      const pending = new Set(ctx.data.series.filter((s) => s.pending).map((s) => s.name));
      const entries = (option.series || [])
        .map((series: any, index: number) => ({ series, index }))
        .filter(
          ({ series }: any) => !series.silent && (series.data?.length || pending.has(series.name)),
        );
      const formulas = new Map(
        (ctx.panel.expressions || []).map((item) => [
          item.name,
          ctx.translate('charts.expressions.tooltipFormula', {
            name: item.name,
            expression: item.expression,
          }),
        ]),
      );
      const unique = new Map<
        string,
        { name: string; color: string; runIds: string[]; title?: string }
      >();
      for (const { series, index } of entries)
        if (!unique.has(series.name))
          unique.set(series.name, {
            name: series.name,
            title: formulas.get(series.randlMetric),
            color:
              series.itemStyle?.color ||
              series.lineStyle?.color ||
              color(seriesRuns[index]?.[0] || series.name, ctx.colors, ctx.dark),
            runIds: seriesRuns[index] || [],
          });
      selectedLegend = Object.fromEntries(
        [...unique.keys()].map((name) => [name, selectedLegend[name] !== false]),
      );
      const legendEnabled = option.legend?.show !== false;
      legendShown = !!option.legend && legendEnabled;
      legendNames = option.legend?.data || [];
      if (option.legend) {
        option.legend.show = false;
        option.legend.type = 'plain';
        option.legend.selected = selectedLegend;
      }
      // The inspector chooses the focused series, so the series ignore the pointer:
      // ECharts would otherwise emphasize whichever line or area lies under it.
      if (inspectHistory) for (const series of option.series) series.silent = true;
      // Replace options atomically, keeping matching chart views and their emphasis.
      // Clearing first paints an empty chart and discards those views on every chunk.
      // Inspector metadata belongs to the application, not ECharts' cloned options.
      const originals = (option.series || []).map((series: any) => {
          const original = series.randlOriginal;
          delete series.randlOriginal;
          return original;
        }),
        originalMeans = (option.series || []).map((series: any) => {
          const mean = series.randlOriginalMean;
          delete series.randlOriginalMean;
          return mean;
        }),
        members = (option.series || []).map((series: any) => {
          const rows = series.randlMembers;
          delete series.randlMembers;
          return rows;
        });
      let nextStructure: string | undefined;
      if (focusedComposition) {
        const stacks = new Map<string, number>();
        const { series: plotted, legend: optionLegend, ...layout } = option;
        nextStructure = JSON.stringify({
          ...layout,
          legend: optionLegend && { ...optionLegend, data: undefined, selected: undefined },
          series: (plotted || []).map((series: any) => {
            if (series.stack !== undefined && !stacks.has(series.stack))
              stacks.set(series.stack, stacks.size);
            return {
              ...series,
              data: undefined,
              name: undefined,
              randlKey: undefined,
              randlRunIds: undefined,
              randlDatumRunIds: undefined,
              randlLabel: undefined,
              stack: series.stack === undefined ? undefined : stacks.get(series.stack),
            };
          }),
        });
      }
      // Merge mode retains its first option. Only reuse cached focused inputs:
      // a new revision must replace the model so obsolete histories can be collected.
      // Replace legend and zoom models too: old run names must not accumulate in
      // legend selection, and a clipped server range must not be zoomed a second time.
      chart.setOption(
        option,
        cachedFocus && nextStructure === structureKey
          ? { replaceMerge: ['series', 'legend', 'dataZoom'], lazyUpdate: false }
          : { notMerge: true, lazyUpdate: false },
      );
      structureKey = nextStructure;
      if (focusedComposition) seenFocus.add(ctx.data.series[0]);
      if (highlightSignature) chart.dispatchAction({ type: 'downplay' });
      highlightSignature = '';
      legend.update(
        {
          ...ctx,
          panel: { ...ctx.panel, settings: { ...ctx.panel.settings, legend: legendEnabled } },
        },
        option.legend ? [...unique.values()] : [],
        selectedLegend,
      );
      inspector.update(
        ctx,
        entries.map(({ series, index }: any) => ({
          name: series.name,
          label: series.randlLabel,
          title: formulas.get(series.randlMetric),
          key: series.randlKey || series.name,
          index,
          stack: series.stack,
          percent: series.randlPercent,
          color: unique.get(series.name)!.color,
          runIds: seriesRuns[index],
          points: series.data,
          original: originals[index],
          originalMean: originalMeans[index],
          members: members[index],
        })),
        selectedLegend,
        inspectHistory,
      );
      inspector.refreshCursor(pendingCursor);
      ready = true;
      if (highlighted.length) applyHighlights(highlighted);
    },
    highlightRuns: (ids, local) => {
      highlighted = ids;
      localHighlight = local;
      inspector.highlightRuns(ids, local);
      // A line chart shows a highlight at once, over its canvas (drawOverlay). Other charts'
      // emphasis redraws the whole canvas, so a linked one, whose readout and dot already
      // follow, redraws once the hovered run has stayed the same for a moment.
      clearTimeout(emphasisTimer);
      emphasisTimer = undefined;
      if (!ready) return;
      if (local || !ids.length || !highlightSignature || plainLines) applyHighlights(ids);
      else
        emphasisTimer = setTimeout(() => {
          emphasisTimer = undefined;
          if (ready) applyHighlights(highlighted);
        }, linkedEmphasisDelay);
    },
    showCursor: (cursor) => {
      pendingCursor = cursor;
      if (inspectHistory) {
        inspector.showCursor(cursor);
        return;
      }
      if (!ready) return;
      if (!cursor || cursor.axis !== cursorAxis()) chart.dispatchAction({ type: 'hideTip' });
      else {
        const pixel = chart.convertToPixel({ xAxisIndex: 0 }, cursor.value);
        if (typeof pixel === 'number' && pixel >= 0 && pixel <= chart.getWidth())
          chart.dispatchAction({ type: 'showTip', x: pixel, y: chart.getHeight() / 2 });
      }
    },
    resize: () => {
      chart.resize();
      if (overlayIndices.length) drawOverlay(overlayIndices);
      legend.resize();
      inspector.refresh();
    },
    destroy: () => {
      clearTimeout(timer);
      clearTimeout(emphasisTimer);
      host.onCursor?.(null);
      ready = false;
      renderHooks.delete(canvas);
      inspector.destroy();
      brush.destroy();
      canvas.removeEventListener('wheel', wheel, true);
      const discarded = [...canvas.querySelectorAll('canvas')];
      chart.dispose();
      for (const node of discarded) node.width = node.height = 0;
      legend.destroy();
      canvas.remove();
      context = undefined;
    },
    exportImage: () => {
      if (legendShown)
        chart.setOption({ legend: { show: true, data: legend.shownNames() } }, { silent: true });
      const image = chart.getDataURL({
        type: 'png',
        pixelRatio: 2,
        backgroundColor: context?.dark ? '#262626' : '#ffffff',
      });
      if (legendShown)
        chart.setOption({ legend: { show: false, data: legendNames } }, { silent: true });
      return image;
    },
  };
}
