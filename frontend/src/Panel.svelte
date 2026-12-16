<script lang="ts">
  import { t, locale, type Message, type MessageKey } from './i18n';

  import { onMount, tick, untrack } from 'svelte';
  import { Button, OverflowMenu, OverflowMenuItem } from 'carbon-components-svelte';
  import Draggable from 'carbon-icons-svelte/lib/Draggable.svelte';
  import Reset from 'carbon-icons-svelte/lib/Reset.svelte';
  import Maximize from 'carbon-icons-svelte/lib/Maximize.svelte';
  import Minimize from 'carbon-icons-svelte/lib/Minimize.svelte';
  import Settings from 'carbon-icons-svelte/lib/Settings.svelte';
  import {
    loadChart,
    storedChart,
    finishInCache,
    chartDataSettings,
    retainHiddenRenderer,
    releaseHiddenRenderer,
    rendererCost,
    chartSelection,
  } from './chart-loader';
  import panelLimits from '../../backend/src/panel-limits.json';
  import { mountPlugin } from './plugins/registry';
  import { ExtensionHost, installedPlugins, type Site } from './extensions/host';
  import { runFocus, settledFocus, setHoveredRuns, plotCursor, type RunFocus } from './hover';
  import { scheduleLinked, cancelLinked } from './linked-frame';
  import { schedulePanel, cancelPanel } from './panel-frame';
  import { focusedRun, focusedSeries, supportsFocusedRun } from './focused-run';
  import { groupValueLabel } from './ui';
  import { apiMessage, tool } from './api';
  import { pluginLocalizer, type Localize } from './plugins/catalogs';
  import { resolveOptions } from '../../backend/src/plugin-options';
  import type {
    Panel,
    Run,
    Plugin,
    ChartData,
    Renderer,
    PanelContext,
    RecordTransform,
    PlotSettings,
    OpenTarget,
  } from './types';
  import { CellGrid, cellWidth } from './cell-grid';
  import { pluginExtent } from './plugins/registry';
  import { Select, SelectItem, Slider } from 'carbon-components-svelte';
  import ChevronLeft from 'carbon-icons-svelte/lib/ChevronLeft.svelte';
  import ChevronRight from 'carbon-icons-svelte/lib/ChevronRight.svelte';
  import { coverflowItems, mediaRuns, mediaPositions } from './panel-session';
  import { axisName, axisPosition, axisTicks, nearestIndex } from './media-axis';
  import ZoomIn from 'carbon-icons-svelte/lib/ZoomIn.svelte';
  import ZoomOut from 'carbon-icons-svelte/lib/ZoomOut.svelte';
  import { mediaCount as fileCount } from '../../backend/src/media-items';
  type ResizeSide = 'left' | 'right';
  let {
    panel,
    emptySelectionText = 'panel.empty.noVisibleRuns',
    colors = {},
    pinned = [],
    runs,
    plugin,
    dark,
    onedit,
    onremove,
    removable = true,
    onduplicate,
    oncopy,
    onmove,
    onresizestart,
    onresizekey,
    resizeLabel = 'workspace.section.resizePanels',
    onreorderstart,
    reordering = false,
    columns = 1,
    position = 0,
    count = 1,
    readonly = false,
    height = 300,
    onsettings,
    session,
    project = '',
    onopen,
    refresh = 0,
  }: {
    panel: Panel;
    emptySelectionText?: MessageKey;
    colors?: Record<string, string>;
    pinned?: string[];
    runs: Run[];
    plugin: Plugin | undefined;
    dark: boolean;
    onedit: () => void;
    onremove: () => void;
    /** Whether the menu offers Delete. */
    removable?: boolean;
    onduplicate: () => void;
    /** Copies the panel into a study or claim report; the menu offers it when given. */
    oncopy?: () => void;
    onmove: (direction: number, keyboard?: boolean) => void;
    /** Starts a resize from the panel's bottom-left or bottom-right corner. */
    onresizestart?: (event: PointerEvent, side: ResizeSide) => void;
    resizeLabel?: Message;
    onresizekey?: (event: KeyboardEvent, side: ResizeSide) => void;
    onreorderstart?: (event: PointerEvent) => void;
    reordering?: boolean;
    columns?: number;
    position?: number;
    count?: number;
    readonly?: boolean;
    height?: number;
    /** Saves settings changed in the panel itself, such as the grid's item size. */
    onsettings?: (settings: PlotSettings) => void;
    /** Keys of this tab's unsaved choices: the section's media step and the panel's own. */
    session?: { section: string; panel: string };
    /** The project of a project-wide panel (data kind `occupancy`); else its runs' project. */
    project?: string;
    /** Opens what the plugin's `onOpen` names, such as a run or a plan. */
    onopen?: (target: OpenTarget) => void;
    /** Changing it reloads a project-wide panel's data. */
    refresh?: number;
  } = $props();
  // Resize handles at the bottom corners that face another panel: none at the section's left
  // or right edge, but a one-column panel keeps its right one. The first is the one keyboard
  // and assistive technology reach; the other repeats it for the pointer.
  let corners = $derived.by((): ResizeSide[] => {
    const column = position % Math.max(1, columns),
      right = columns <= 1 || column < columns - 1,
      left = columns > 1 && column > 0;
    return right ? (left ? ['right', 'left'] : ['right']) : ['left'];
  });
  /** The corner a mouse is within `nearCorner` px of, which shows its resize handle. */
  const nearCorner = 40;
  let near = $state<ResizeSide | undefined>();
  function trackCorner(event: PointerEvent) {
    if (event.pointerType !== 'mouse' || expanded || readonly || !onresizestart) return;
    const box = container.getBoundingClientRect(),
      low = box.bottom - event.clientY <= nearCorner,
      side = !low
        ? undefined
        : event.clientX - box.left <= nearCorner
          ? 'left'
          : box.right - event.clientX <= nearCorner
            ? 'right'
            : undefined;
    if (side !== near) near = side;
  }
  let container: HTMLElement, plot: HTMLDivElement;
  let visible = $state(false),
    // On screen now, without the half-screen margin `visible` draws ahead with.
    onScreen = $state(false),
    loading = $state(false),
    status = $state<Message>(''),
    renderError = $state<Message>(''),
    focusWithin = $state(false),
    expanded = $state(false),
    data = $state.raw<ChartData | null>(null),
    renderer = $state.raw<Renderer | undefined>(),
    range = $state.raw<{ xMin: number; xMax: number } | null>(null);
  // Full screen puts the panel in the top layer over the whole viewport and makes
  // everything else inert, so focus stays in the panel until it is restored.
  $effect(() => {
    if (!expanded) return;
    const node = container,
      inert: HTMLElement[] = [];
    node.setAttribute('popover', 'manual');
    node.showPopover();
    for (let child: HTMLElement | null = node; child?.parentElement; child = child.parentElement)
      for (const sibling of child.parentElement.children)
        if (sibling !== child && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true;
          inert.push(sibling);
        }
    node.querySelector<HTMLElement>('.chart-expand')?.focus({ preventScroll: true });
    return () => {
      for (const element of inert) element.inert = false;
      if (node.matches(':popover-open')) node.hidePopover();
      node.removeAttribute('popover');
      void tick().then(() =>
        node.querySelector<HTMLElement>('.chart-expand')?.focus({ preventScroll: true }),
      );
    };
  });
  function startTitleDrag(event: PointerEvent) {
    if (
      event.pointerType === 'touch' &&
      !(event.currentTarget as HTMLElement).classList.contains('panel-drag-handle')
    )
      return;
    onreorderstart?.(event);
  }
  let computed = $derived(plugin?.settings.common.includes('expressions') ? panel.expressions || [] : []);
  let metrics = $derived(
    panel.metrics?.length ? panel.metrics : computed.length ? [] : [panel.metric],
  );
  // Computed metrics and multi-metric stacks are evaluated per record before sampling. With
  // computed metrics, plain metrics travel as ${name} so every series comes from one request.
  let recordTransform = $derived<RecordTransform | undefined>(
    computed.length
      ? {
          kind: 'compute',
          expressions: [
            ...metrics.map((name) => ({ name, expression: '${' + name + '}' })),
            ...computed,
          ],
          ...(plugin?.recordTransform && metrics.length + computed.length > 1
            ? { align: plugin.recordTransform.normalization }
            : {}),
        }
      : plugin?.recordTransform && metrics.length > 1
        ? plugin.recordTransform
        : undefined,
  );
  let requestMetrics = $derived(
    recordTransform?.kind === 'compute'
      ? recordTransform.expressions.map((item) => item.name)
      : metrics,
  );
  let plotSettings = $derived({
    ...panel.settings,
    ...(plugin?.metricSelection === 'xy' && metrics.length > 1 ? { xAxis: metrics[1] } : {}),
    ...range,
  });
  // Every compared run is plotted unless the panel, section, or workspace sets a run limit.
  let runLimit = $derived(
    typeof plotSettings.maxRuns === 'number' ? plotSettings.maxRuns : undefined,
  );
  let grouped = $derived(
    plugin?.dataKind !== 'media' && !!plotSettings.groupBy && plotSettings.groupBy !== 'none',
  );
  let requestedRuns = $derived(
    grouped
      ? runs
      : [
          ...runs.filter((run) => pinned.includes(run.id)),
          ...runs
            .filter((run) => !pinned.includes(run.id))
            .slice(
              0,
              runLimit === undefined
                ? undefined
                : Math.min(
                    runLimit,
                    panelLimits.chartRuns - runs.filter((run) => pinned.includes(run.id)).length,
                  ),
            ),
        ],
  );
  // Grouped charts aggregate every selected run on the server; others plot a bounded set.
  let overRequestLimit = $derived(!grouped && requestedRuns.length > panelLimits.chartRuns);
  let focused = $derived(
    plotSettings.maxRuns === 'focused' && supportsFocusedRun(plugin, requestMetrics.length),
  );
  // Focus on hover follows the settled hover (hover.ts), so sweeping across runs redraws these
  // panels once the pointer rests, never for each run it crosses. Load only the displayed
  // run: every candidate would otherwise use the transform input budget before any output.
  let demandRun = $derived(
    focused && !grouped
      ? focusedRun(requestedRuns, readonly ? null : $settledFocus, panel.id)
      : undefined,
  );
  // Grid and Coverflow: a cell per run or group for plugins that declare cellLayout. Focused
  // run takes precedence, and a single run draws as one chart.
  let cellMode = $derived(
    plugin?.settings.common.includes('cellLayout') &&
      (plotSettings.layout === 'grid' || plotSettings.layout === 'coverflow') &&
      !focused &&
      (grouped || requestedRuns.length > 1)
      ? plotSettings.layout
      : undefined,
  );
  let cells = $derived(cellMode === 'grid');
  const toolbarHeight = 32;
  // The slider's size while it moves; releasing it saves the size to the panel.
  let draggedSize = $state<number | undefined>();
  let itemSize = $derived(draggedSize ?? plotSettings.itemSize ?? panelLimits.itemSize.chart);
  $effect(() => {
    plotSettings.itemSize;
    draggedSize = undefined;
  });
  let gridState = $state({ count: 0, size: 0, mounted: 0, exportable: false });
  // Panel extensions (docs/reference/panel-extensions.md): the renderer's host follows the
  // panel's settings and data, and the `panel` point lays the plot area out with the slots and
  // overlays of the extensions on for this panel.
  let extensionHost = $state.raw<ExtensionHost | undefined>();
  let plotArea: HTMLDivElement;
  $effect(() => {
    extensionHost?.update({
      settings: plotSettings,
      panel: { id: panel.id, plugin: panel.plugin, title: panel.title },
      chart: displayedData ?? null,
      dark,
      locale: $locale,
      translate: $t,
    });
  });
  let panelPoint = $derived(
    !!extensionHost && $installedPlugins && extensionHost.api.has('panel'),
  );
  $effect(() => {
    const host = extensionHost;
    if (!host || !panelPoint) return;
    let site: Site | undefined = untrack(() =>
      host.mount('panel', { container: plotArea, content: plot, use: 'panel' }),
    );
    return () => site?.destroy();
  });
  // Export PNG applies when the plugin's renderers export images; a grid composes its cells'.
  let exportable = $derived(
    renderer instanceof CellGrid ? gridState.exportable : !!renderer?.exportImage,
  );
  let cellToolbar = $derived(cells && gridState.count > 1 && !readonly);
  // The size the toolbar shows: a grid's effective size, or a media panel's own.
  let sizeShown = $derived(cells ? gridState.size : itemSize);
  function commitSize(size: number) {
    const next = Math.max(
      panelLimits.itemSize.min,
      Math.min(panelLimits.itemSize.max, Math.round(size / panelLimits.itemSize.step) * panelLimits.itemSize.step),
    );
    draggedSize = next;
    onsettings?.({ itemSize: next });
  }
  let fetchRuns = $derived(
    demandRun ? requestedRuns.filter((run) => run.id === demandRun.id) : requestedRuns,
  );
  // Media: the position shown across runs, a value on the panel's X axis (the step by
  // default), is shared by a section's media panels on that axis in this tab (absent: the
  // latest, following new data). Steps of one run show the run chosen here, by default the
  // newest.
  let mediaPanel = $derived(plugin?.dataKind === 'media');
  let tiled = $derived(!!plugin?.settings.common.includes('itemLayout'));
  let mediaAcross = $derived(tiled && plotSettings.mediaAcross === 'steps' ? 'steps' : 'runs');
  let mediaAxis = $derived(plotSettings.xAxis || '_step');
  let sessionKeys = $derived(session ?? { section: panel.id, panel: panel.id });
  let positionKey = $derived(
    sessionKeys.section + (mediaAxis === '_step' ? '' : '\0' + mediaAxis),
  );
  let mediaPosition = $derived($mediaPositions.get(positionKey));
  let mediaRun = $derived(
    mediaAcross === 'steps'
      ? (fetchRuns.find((run) => run.id === $mediaRuns.get(sessionKeys.panel)) ??
          focusedRun(fetchRuns, null, panel.id))
      : undefined,
  );
  // The run a media panel shows alone (Coverflow's run tab), as its renderer reports it: the
  // slider then spans that run's media instead of every run's.
  let shownRun = $state<string | undefined>();
  function watchShownRun(node: HTMLElement) {
    const listen = (event: Event) => {
      shownRun = (event as CustomEvent<{ run?: string }>).detail.run;
    };
    node.addEventListener('randl:media-run', listen);
    return { destroy: () => node.removeEventListener('randl:media-run', listen) };
  }
  let catalogRun = $derived(
    mediaAcross === 'runs' && fetchRuns.some((run) => run.id === shownRun) ? shownRun : undefined,
  );
  let xValues = $derived(data?.xValues || []);
  /** The value the slider's thumb is on while it is dragged; released, it is chosen. */
  let draggedPosition = $state<number | undefined>();
  /** Set while the pointer holds the slider; the slider also writes back values it is given. */
  let sliding = false;
  function choosePosition(index: number) {
    sliding = false;
    draggedPosition = undefined;
    // Choosing the last value follows the latest again.
    mediaPositions.set(
      positionKey,
      index >= xValues.length - 1 ? undefined : xValues[Math.max(0, index)],
    );
  }
  let positionIndex = $derived.by(() => {
    const x = data?.x;
    if (x == null) return xValues.length - 1;
    let index = xValues.length - 1;
    while (index > 0 && xValues[index] > x) index--;
    return index;
  });
  let positionShown = $derived(draggedPosition ?? xValues[positionIndex] ?? data?.x ?? 0);
  // The slider's track is the axis, and its thumb rests only on values with media: the
  // pointer takes the nearest one, and the keys step through them.
  const sliderSteps = 1000;
  let sliderRange = $derived.by(() => {
    const min = xValues[0] ?? 0,
      max = xValues.at(-1) ?? 0;
    return { min, max: max > min ? max : min + 1, step: max > min ? (max - min) / sliderSteps : 1 };
  });
  // Hovering the slider marks the values with media along its track. Ticks closer than
  // tickGap pixels to the previous one shown are left out (the track is the slider less its padding).
  const tickGap = 8;
  let sliderWidth = $state(0);
  let sliderTicks = $derived(
    axisTicks(xValues, sliderRange.min, sliderRange.max, sliderWidth - 16, tickGap),
  );
  // The value under the thumb is chosen when the pointer lets go. The slider's own change
  // event is not enough: it misses a press released before its listeners are in place.
  function sliderPress() {
    sliding = true;
    const release = () => {
      removeEventListener('pointerup', release, true);
      removeEventListener('pointercancel', release, true);
      setTimeout(() => {
        if (!sliding) return;
        if (draggedPosition !== undefined) choosePosition(xValues.indexOf(draggedPosition));
        sliding = false;
      });
    };
    addEventListener('pointerup', release, true);
    addEventListener('pointercancel', release, true);
  }
  function sliderKey(event: KeyboardEvent) {
    const last = xValues.length - 1,
      page = Math.max(1, Math.round(last / 10)),
      moves: Record<string, number> = {
        ArrowLeft: positionIndex - 1,
        ArrowDown: positionIndex - 1,
        ArrowRight: positionIndex + 1,
        ArrowUp: positionIndex + 1,
        PageDown: positionIndex - page,
        PageUp: positionIndex + page,
        Home: 0,
        End: last,
      };
    if (!(event.key in moves) || !(event.target as HTMLElement).matches('[role="slider"]')) return;
    event.preventDefault();
    event.stopPropagation();
    choosePosition(Math.max(0, Math.min(last, moves[event.key])));
  }
  let mediaCount = $derived.by(() => {
    let shown = 0,
      total = 0;
    for (const entry of data?.entries || [])
      if (entry.value) {
        const files = fileCount(entry.value);
        shown += files;
        total += entry.files ?? files;
      }
    return { shown, total };
  });
  let mediaToolbar = $derived(mediaPanel && !readonly && !!data?.entries);
  // Step and layout changes are announced once they settle, never on hover.
  let announcement = $state('');
  $effect(() => {
    const text =
      mediaPanel && data?.x != null
        ? $t('media.toolbar.announce', {
            position: axisPosition(mediaAxis, data.x, $t, $locale),
            count: mediaCount.shown,
          })
        : '';
    const timer = setTimeout(() => (announcement = text), 500);
    return () => clearTimeout(timer);
  });
  // Keys on a grid tile or Coverflow: [ and ] step through the values with media; + and - resize
  // grid items.
  function plotKey(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (!target.closest('[role="gridcell"], .carousel-slide, .carousel-chip')) return;
    if ((event.key === '[' || event.key === ']') && mediaPanel && mediaAcross === 'runs') {
      event.preventDefault();
      choosePosition(positionIndex + (event.key === ']' ? 1 : -1));
    } else if (['+', '=', '-'].includes(event.key) && target.closest('[role="gridcell"]')) {
      event.preventDefault();
      commitSize(sizeShown + (event.key === '-' ? -40 : 40));
    }
  }
  let displayedSeries = $derived(
    focused && data
      ? focusedSeries(data.series, requestedRuns, readonly ? null : $settledFocus, panel.id)
      : undefined,
  );
  let displayedData = $derived(
    focused && data ? { ...data, series: displayedSeries ? [displayedSeries] : [] } : data,
  );
  let displayedName = $derived(
    displayedSeries?.group?.field === 'all'
      ? $t('charts.groups.allRuns')
      : displayedSeries?.group
        ? groupValueLabel(displayedSeries.group.field, displayedSeries.group.value, $t)
        : displayedSeries?.name,
  );
  let focusedEmpty = $derived(
    focused &&
      displayedSeries &&
      !loading &&
      !Object.values(displayedSeries.values).some((points) => points.length),
  );
  // A compact count stays readable when the note shrinks; the sentence describes it.
  let limitCounts = $derived(
    runLimit === undefined || overRequestLimit
      ? null
      : grouped
        ? data?.groupCount && data.series.length < data.groupCount
          ? { groups: true, shown: data.series.length, total: data.groupCount }
          : null
        : requestedRuns.length < runs.length
          ? { groups: false, shown: requestedRuns.length, total: runs.length }
          : null,
  );
  let limitNote = $derived(
    limitCounts
      ? $t(limitCounts.groups ? 'panel.limit.groups' : 'panel.limit.runs', {
          shown: limitCounts.shown,
          total: limitCounts.total,
        })
      : '',
  );
  let limitText = $derived(
    limitCounts
      ? $t(limitCounts.groups ? 'panel.limit.groupsTitle' : 'panel.limit.runsTitle', {
          shown: limitCounts.shown,
          total: limitCounts.total,
        })
      : '',
  );
  // Without downsampling, a panel stops at its point limit and says so.
  let pointCounts = $derived(
    data?.pointLimit && data.resolution === 'full'
      ? {
          shown: data.series.reduce(
            (sum, series) =>
              sum +
              Object.values(series.values).reduce((count, points) => count + points.length, 0),
            0,
          ),
          total: data.pointLimit.total,
          limit: data.pointLimit.limit,
        }
      : null,
  );
  // CSS pixels across the plot, rounded up to a power of two so resizing within a
  // step reuses the loaded points.
  // Grid cells request at their own plot width; the server splits the panel's point budget.
  let plotWidth = $state(0),
    plotHeight = $state(0),
    laidOut = $derived(plotWidth > 0),
    pixels = $derived(
      Math.min(
        panelLimits.chartPixels,
        2 **
          Math.ceil(
            Math.log2(
              Math.max(
                16,
                cells ? cellWidth(plotWidth - 16, plotHeight - toolbarHeight, itemSize) : plotWidth,
              ),
            ),
          ),
      ),
    );
  // Grouped requests name the shared run selection instead of listing up to 100,000 IDs.
  let selection = $derived(
    grouped && plugin?.dataKind !== 'media' ? chartSelection(fetchRuns) : undefined,
  );
  let requestKey = $derived(
    JSON.stringify({
      endpoint: plugin?.dataKind === 'media' ? '/api/media' : '/api/chart',
      count: fetchRuns.length,
      request: {
        ...(selection ? { selection: selection.token } : { runs: fetchRuns.map((r) => r.id) }),
        ...(plugin?.dataKind === 'media'
          ? {
              metric: panel.metric,
              files: plotSettings.mediaFiles ?? panelLimits.media.files.default,
              ...(mediaAcross === 'steps'
                ? { across: 'steps', run: mediaRun?.id }
                : {
                    ...(mediaAxis === '_step' ? {} : { xAxis: mediaAxis }),
                    ...(mediaPosition === undefined ? {} : { x: mediaPosition }),
                    ...(catalogRun ? { xRun: catalogRun } : {}),
                  }),
            }
          : {
              metrics: requestMetrics,
              mode: plugin?.dataKind === 'snapshot' ? 'snapshot' : 'history',
              ...(plugin?.dataKind === 'snapshot' ? {} : { pixels }),
              ...(recordTransform ? { recordTransform } : {}),
              settings: chartDataSettings({
                ...plotSettings,
                maxRuns: grouped ? runLimit : undefined,
                ...(!plugin?.settings.common.includes('axes')
                  ? { xAxis: undefined, xMin: undefined, xMax: undefined }
                  : {}),
                ...(!plugin?.settings.common.includes('spread') ? { spread: undefined } : {}),
              }),
            }),
      },
      versions:
        selection?.versions ??
        JSON.stringify(
          fetchRuns
            .map((r) => [r.id, r.revision])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        ),
    }),
  );
  let axisKey = $derived(
    JSON.stringify([panel.settings?.xAxis, panel.settings?.xMin, panel.settings?.xMax, panel.id]),
  );
  $effect(() => {
    axisKey;
    range = null;
  });
  // `retained` keeps a hidden panel's renderer and data until the shared limit evicts it.
  let showing = $derived(visible || expanded || focusWithin),
    retained = $state(false),
    active = $derived(showing || retained);
  const owner = {};
  $effect(() => {
    if (showing) {
      retained = true;
      releaseHiddenRenderer(owner);
    } else if (untrack(() => retained)) {
      const bytes = untrack(() => {
        const data = displayedData;
        const original =
          plugin?.settings.common.includes('original') &&
          plotSettings.showOriginal &&
          plotSettings.smoothingMethod !== 'none';
        const series =
          data?.series.reduce(
            (count, item) =>
              count +
              data!.metrics.length * (original ? 2 : 1) +
              (plotSettings.spread && plotSettings.spread !== 'none'
                ? Object.keys(item.bands || {}).length * 2
                : 0),
            0,
          ) || 0;
        return rendererCost(plot, data, series);
      });
      retainHiddenRenderer(
        owner,
        () => (retained = false),
        bytes,
        untrack(() => (cells ? Math.max(1, gridState.mounted) : 1)),
      );
    }
  });
  onMount(() => {
    // Panels draw half a screen before they come into view, so those a section's change in
    // height or a short scroll brings in are drawn already. Pages beside a section's current
    // one are clipped from the area, so they stay hidden.
    const observer = new IntersectionObserver(([entry]) => (visible = entry.isIntersecting), {
      root: readonly ? null : document.querySelector('main'),
      rootMargin: '50% 0px',
    });
    observer.observe(container);
    const screen = new IntersectionObserver(([entry]) => (onScreen = entry.isIntersecting), {
      root: readonly ? null : document.querySelector('main'),
    });
    screen.observe(container);
    plotWidth = plot.clientWidth;
    plotHeight = plot.clientHeight;
    const resize = new ResizeObserver(([entry]) => {
      plotWidth = entry.contentRect.width;
      plotHeight = entry.contentRect.height;
      renderer?.resize();
    });
    resize.observe(plot);
    return () => {
      observer.disconnect();
      screen.disconnect();
      resize.disconnect();
      releaseHiddenRenderer(owner);
      cancelLinked(owner);
      cancelPanel(owner);
    };
  });
  $effect(() => {
    const current = plugin;
    if (!active) return;
    if (!current?.enabled) {
      renderError = 'panel.errors.pluginUnavailable';
      return;
    }
    renderError = '';
    // Each mounted renderer has its panel's extension host (docs/reference/panel-extensions.md),
    // which follows the extension choices of the panel's settings.
    const host = new ExtensionHost(current.id);
    extensionHost = host;
    if (cellMode) {
      const grid = new CellGrid(
        plot,
        {
          plugin: current,
          extensions: host.api,
          // Panels are keyed by ID; the panel object itself is new on every parent update.
          panelId: untrack(() => panel.id),
          onRange: (next) => (range = next),
          onHover: (ids) => {
            if (!readonly) setHoveredRuns(panel.id, ids);
          },
          onCursor: (key, cursor) => {
            if (readonly) return;
            const source = panel.id + '#' + key;
            if (cursor) plotCursor.set({ ...cursor, source });
            else if (untrack(() => $plotCursor)?.source === source) plotCursor.set(null);
          },
          onError: (error) => (renderError = apiMessage(error)),
          onState: (state) => (gridState = state),
          current: () => $coverflowItems.get(sessionKeys.panel),
          onCurrent: (key) => coverflowItems.set(sessionKeys.panel, key),
        },
        untrack(() => itemSize),
        cellMode,
      );
      renderer = grid;
      return () => {
        grid.destroy();
        host.destroy();
        if (extensionHost === host) extensionHost = undefined;
        if (!readonly) setHoveredRuns(panel.id, []);
        if (renderer === grid) renderer = undefined;
      };
    }
    let stopped = false,
      owned: Renderer | undefined;
    void mountPlugin(
      current,
      plot,
      (next) => (range = next),
      (ids) => {
        if (!readonly) setHoveredRuns(panel.id, ids);
      },
      (error) => {
        if (!stopped) renderError = apiMessage(error);
      },
      (cursor) => {
        if (readonly) return;
        if (cursor) plotCursor.set({ ...cursor, source: panel.id });
        else if ($plotCursor?.source === panel.id) plotCursor.set(null);
      },
      (target) => onopen?.(target),
      host.api,
    )
      .then((value) => {
        owned = value;
        if (stopped) value.destroy();
        else renderer = value;
      })
      .catch((error) => {
        if (!stopped) renderError = apiMessage(error);
      });
    return () => {
      stopped = true;
      owned?.destroy();
      host.destroy();
      if (extensionHost === host) extensionHost = undefined;
      if (!readonly) setHoveredRuns(panel.id, []);
      if (renderer === owned) renderer = undefined;
    };
  });
  // Live runs bump their revision with every row they stream, which would redraw every chart
  // showing them each time. A panel takes new points on a shared 2 s tick, so the charts on
  // screen redraw together in one frame; only while on screen (one scrolled into view catches
  // up), and not during a hover gesture (the hovered run or cursor changed within the last
  // second), catching up once the pointer rests or leaves. Any other change to what it shows
  // applies at once.
  const liveEvery = 2000,
    hoverSettle = 1000;
  let liveKey = $state(untrack(() => requestKey)),
    liveAt = 0,
    hoverEnded = 0,
    // The key a live update (new points only) set, which draws once its points are all in.
    liveOnly = '',
    wasSeen = false;
  // Each change of the hovered run or the cursor restarts the gesture's quiet period.
  let hoverState = $derived(readonly ? null : [$plotCursor, $runFocus]);
  $effect(() => {
    void hoverState;
    hoverEnded = performance.now();
  });
  const withoutVersions = (key: string) => {
    const { versions: _, ...rest } = JSON.parse(key);
    return JSON.stringify(rest);
  };
  $effect(() => {
    const next = requestKey,
      current = liveKey,
      seen = onScreen || focused || readonly;
    void hoverState;
    const arrived = seen && !wasSeen;
    wasSeen = seen;
    if (next === current) return;
    if (withoutVersions(next) !== withoutVersions(current) || !untrack(() => data)) {
      liveKey = next;
      liveAt = performance.now();
      return;
    }
    if (!seen) return;
    // A panel coming into view with points it has not drawn catches up at once.
    if (arrived) {
      liveOnly = next;
      liveKey = next;
      liveAt = performance.now();
      return;
    }
    const now = performance.now(),
      // The next shared tick at least `liveEvery` after this panel's last update.
      earliest = Math.max(liveAt + liveEvery, hoverEnded + hoverSettle, now),
      wait = Math.ceil(earliest / liveEvery) * liveEvery - now,
      timer = setTimeout(() => {
        liveOnly = next;
        liveKey = next;
        liveAt = performance.now();
      }, wait);
    return () => clearTimeout(timer);
  });
  // Identifies the response in `data`, so a stored copy is not shown again.
  let shown = '';
  $effect(() => {
    if (!plugin?.enabled || !active) {
      data = null;
      shown = '';
      return;
    }
    if (!showing || occupancyPanel) return;
    const { endpoint, request, versions, count } = JSON.parse(liveKey);
    if (!laidOut) return;
    if (!count) {
      data = null;
      shown = '';
      status = emptySelectionText;
      return;
    }
    if (overRequestLimit) {
      data = null;
      shown = '';
      status = {
        key: 'panel.limit.visibleRuns',
        values: { limit: panelLimits.chartRuns, count: requestedRuns.length },
      };
      return;
    }
    const show = (result: ChartData, id: string, partial = false) => {
      shown = id;
      // An unchanged media response keeps the mounted tiles and any playback.
      if (
        !result.entries ||
        JSON.stringify([result.entries, result.xValues, result.x, result.xAxis]) !==
          JSON.stringify(untrack(() => [data?.entries, data?.xValues, data?.x, data?.xAxis]))
      )
        data = result;
      const empty = !(
        result.entries?.some((entry) => entry.value) ||
        result.series.some(
          (s) =>
            Object.values(s.values).some((v) => v.length) ||
            Object.values(s.attributes || {}).some((value) => value != null),
        )
      );
      if (partial) {
        if (!empty) status = '';
        return;
      }
      status = empty ? 'panel.empty.noData' : '';
    };
    // A panel returning to view, shrinking or lowering its resolution draws stored
    // points at once. Otherwise the closest stored points stay in view until the
    // missing ones arrive.
    const stored = storedChart(endpoint, request, versions);
    if (stored && shown !== stored.id + '|' + stored.versions)
      show(stored.read(), stored.id + '|' + stored.versions);
    if (stored?.current) return;
    const controller = new AbortController(),
      id = JSON.stringify([endpoint, request]) + '|' + versions;
    if (!untrack(() => data)) status = 'common.status.loading';
    loading = true;
    const progressive = liveKey !== liveOnly;
    // A live update keeps the chart as it is until its new points are all in, so it takes no
    // partial charts.
    void loadChart(
      endpoint,
      request,
      versions,
      controller.signal,
      progressive
        ? (partial) => {
            if (controller.signal.aborted) return;
            // Runs that have not arrived yet are named from the run list for the legend.
            const names = new Map(untrack(() => runs).map((run) => [run.id, run.display_name]));
            show(
              {
                ...partial,
                series: partial.series.map((s) =>
                  s.name ? s : { ...s, name: names.get(s.id) || s.id },
                ),
              },
              id,
              true,
            );
          }
        : undefined,
    )
      .then((result) => {
        if (!controller.signal.aborted) show(result, id);
      })
      .catch((error) => {
        if (error.name !== 'AbortError') status = apiMessage(error);
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });
    return () => {
      loading = false;
      // Finish started focus loads into the shared cache. They keep their scheduler
      // slot until completion, so rapid hovering cannot flood the database worker.
      controller.abort(untrack(() => showing && !focused) ? undefined : finishInCache);
    };
  });
  // A project-wide occupancy panel loads its project's timeline, then again each minute
  // while shown, and whenever `refresh` changes.
  let occupancyPanel = $derived(plugin?.dataKind === 'occupancy'),
    occupancyProject = $derived(
      project || (runs[0] ? runs[0].entity + '/' + runs[0].project : ''),
    );
  $effect(() => {
    if (!occupancyPanel || !plugin?.enabled || !active || !showing || !occupancyProject) return;
    refresh;
    const target = occupancyProject;
    let stopped = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      loading = true;
      if (!untrack(() => data)) status = 'common.status.loading';
      try {
        const result = await tool('project_occupancy', { project: target });
        if (stopped) return;
        data = { ...result, series: [], metrics: [] } as unknown as ChartData;
        status = result.hosts.length ? '' : 'panel.empty.occupancy';
      } catch (error) {
        if (!stopped) status = apiMessage(error);
      } finally {
        if (!stopped) {
          loading = false;
          timer = setTimeout(load, 60_000);
        }
      }
    };
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
      loading = false;
    };
  });
  // The live item size and the plugin's extent export reach the grid.
  $effect(() => {
    if (renderer instanceof CellGrid) renderer.setSize(itemSize);
  });
  $effect(() => {
    const grid = renderer;
    if (!(grid instanceof CellGrid) || !plotSettings.sharedY || !plugin) return;
    let stale = false;
    void pluginExtent(plugin).then((extent) => {
      if (!stale) grid.setExtent(extent);
    });
    return () => {
      stale = true;
      grid.setExtent(undefined);
    };
  });
  // Plugin options reach the renderer resolved and defaulted, not inside `panel.settings`.
  let options = $derived(
    plugin ? resolveOptions(plugin.settings.options, plotSettings.options?.[plugin.id]).values : {},
  );
  let localize = $state.raw<Localize | undefined>();
  $effect(() => {
    const current = plugin,
      language = $locale;
    if (!current) return;
    let stale = false;
    localize = undefined;
    void pluginLocalizer(current, language).then((next) => {
      if (!stale) localize = next;
    });
    return () => {
      stale = true;
    };
  });
  // A hidden retained renderer defers changes (colors, theme, smoothing) until it
  // returns; returning without changes redraws nothing.
  let pending: { renderer: Renderer; context: PanelContext } | null = null,
    updateToken = {};
  function applyPending() {
    if (!pending) return;
    schedulePanel(owner, () => {
      const { renderer: current, context } = pending!,
        token = {};
      pending = null;
      updateToken = token;
      try {
        renderError = '';
        // A queued linked highlight must not lag the new data it describes.
        if (!readonly)
          current.highlightRuns?.($runFocus?.ids || [], $runFocus?.source === panel.id);
        const update = current.update(context);
        if (update instanceof Promise)
          update.catch((error) => {
            if (updateToken === token) renderError = { text: error.message };
          });
      } catch (error) {
        renderError = { text: (error as Error).message };
      }
    });
  }
  $effect(() => {
    const current = renderer,
      values = displayedData,
      messages = localize,
      { options: _, ...settings } = plotSettings,
      context = {
        locale: $locale,
        translate: $t,
        localize: messages!,
        options,
        colors,
        data: values!,
        panel: {
          ...panel,
          // With computed metrics, a renderer plots every requested series as a metric.
          ...(values?.recordTransform?.kind === 'compute'
            ? { metric: values.metrics[0], metrics: values.metrics }
            : {}),
          settings: {
            ...(values?.xAxis ? { xAxis: values.xAxis } : {}),
            ...settings,
            // Media tiles follow the size slider while it moves.
            ...(tiled ? { itemSize } : {}),
          },
        },
        dark,
      };
    if (!current || !values || !messages) {
      pending = null;
      cancelPanel(owner);
      return;
    }
    pending = { renderer: current, context };
    if (untrack(() => showing)) applyPending();
    return () => {
      updateToken = {};
    };
  });
  $effect(() => {
    if (showing) applyPending();
    else cancelPanel(owner);
  });
  let wasOrigin = false,
    lastLocal = false;
  let lastFocus: RunFocus | null | undefined;
  let lastRenderer: Renderer | undefined;
  $effect(() => {
    const current = renderer,
      focus = $runFocus,
      cursor = $plotCursor;
    if (!current || readonly || !showing) {
      cancelLinked(owner);
      wasOrigin = false;
      lastRenderer = undefined;
      return;
    }
    if (current !== lastRenderer) cancelLinked(owner);
    const local = focus?.source === panel.id;
    // A grid cell's cursor is this panel's own; its sibling cells follow it at once.
    const origin =
      local || cursor?.source === panel.id || !!cursor?.source.startsWith(panel.id + '#');
    // Linked hover state redraws charts, so only panels on screen take it; one scrolled into
    // view catches up with the latest (its last focus is kept until then).
    if (!origin && !wasOrigin && !onScreen && !focused) {
      cancelLinked(owner);
      return;
    }
    const immediate = origin || wasOrigin;
    const job = {
      ...(current.highlightRuns &&
      (immediate || current !== lastRenderer || focus !== lastFocus || local !== lastLocal)
        ? { highlight: () => current.highlightRuns!(focus?.ids || [], local) }
        : {}),
      cursor:
        current.showCursor && cursor?.source !== panel.id
          ? () => current.showCursor!(cursor)
          : undefined,
    };
    if (immediate) {
      cancelLinked(owner);
      job.highlight?.();
      job.cursor?.();
    } else if (job.highlight || job.cursor)
      scheduleLinked(owner, job, focused ? -Infinity : container.offsetTop);
    wasOrigin = origin;
    lastRenderer = current;
    lastFocus = focus;
    lastLocal = local;
  });

  function exportCSV() {
    const data = displayedData;
    if (!data) return;
    const cell = (value: unknown) => '"' + String(value).replaceAll('"', '""') + '"';
    let csv = data.snapshot ? 'series,metric,value\n' : 'series,metric,x,value\n';
    for (const series of data.series) {
      if (data.snapshot)
        for (const [metric, value] of Object.entries(series.attributes || {}))
          csv += `${cell(series.name)},${cell(metric)},${cell(value ?? '')}\n`;
      else
        for (const [metric, points] of Object.entries(series.values))
          for (const [x, y] of points) csv += `${cell(series.name)},${cell(metric)},${x},${y}\n`;
    }
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })),
      a = document.createElement('a');
    a.href = url;
    a.download = (panel.title || panel.metric).replace(/[^a-z0-9_-]/gi, '_') + '-chart.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<svelte:window
  onkeydown={(event) => {
    if (
      event.key === 'Escape' &&
      expanded &&
      ![...document.querySelectorAll(':popover-open')].some((open) => open !== container)
    )
      expanded = false;
  }}
/>
<!-- svelte-ignore a11y_no_noninteractive_element_interactions (Focus tracking retains the active chart during viewport scrolling.) -->
<article
  class="chart"
  class:fullscreen={expanded}
  class:reordering
  bind:this={container}
  onfocusin={() => (focusWithin = true)}
  onfocusout={(event) => (focusWithin = container.contains(event.relatedTarget as Node))}
  onpointermovecapture={trackCorner}
  onpointerleave={() => (near = undefined)}
  data-panel-id={panel.id}
  aria-busy={loading}
  style:height={expanded ? undefined : height + 'px'}
  aria-label={panel.title || panel.metric}
>
  <div class="chart-header">
    <!-- svelte-ignore a11y_no_static_element_interactions (Blank space after the title keeps the title's pointer drag; the reorder button is the keyboard equivalent.) -->
    <div
      class="panel-title-drag-region"
      onpointerdown={readonly || expanded || !onreorderstart
        ? undefined
        : (event) => event.target === event.currentTarget && startTitleDrag(event)}
    >
      <!-- Only a workspace reorders its panels; a report moves them through the panel menu. -->
      {#if !readonly && !expanded && onreorderstart}<button
          type="button"
          class="panel-drag-handle"
          title={$t('panel.reorder', { name: panel.title || panel.metric })}
          aria-label={$t('panel.reorder', { name: panel.title || panel.metric })}
          aria-describedby="panel-reorder-help"
          onpointerdown={startTitleDrag}
          onkeydown={(event) => {
            if (['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) {
              event.preventDefault();
              onmove(
                event.key === 'ArrowUp'
                  ? -columns
                  : event.key === 'ArrowDown'
                    ? columns
                    : event.key === 'ArrowLeft'
                      ? -1
                      : 1,
              );
            }
          }}><Draggable size={16} /></button
        >{/if}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions (The title is a pointer drag surface; the reorder button and menu provide keyboard equivalents.) -->
      <h3
        class="chart-title"
        tabindex="-1"
        title={panel.title || panel.metric}
        aria-describedby={[
          displayedSeries && 'focused-' + panel.id,
          limitNote && 'limit-' + panel.id,
          pointCounts && 'point-limit-' + panel.id,
        ]
          .filter(Boolean)
          .join(' ') || undefined}
        onpointerdown={readonly || expanded ? undefined : startTitleDrag}
      >
        {panel.title || panel.metric}
      </h3>
      {#if displayedSeries}<span
          class="chart-limit chart-focused-run"
          id={'focused-' + panel.id}
          title={$t('panel.focusedRun', { name: displayedName! })}>{displayedName}</span
        >{/if}{#if limitNote}<span class="chart-limit" title={limitText}
          ><span aria-hidden="true">{limitNote}</span><span
            class="bx--visually-hidden"
            id={'limit-' + panel.id}>{limitText}</span
          ></span
        >{/if}{#if pointCounts}<span
          class="chart-limit"
          title={$t('panel.limit.pointsTitle', pointCounts)}
          ><span aria-hidden="true">{$t('panel.limit.points', pointCounts)}</span><span
            class="bx--visually-hidden"
            id={'point-limit-' + panel.id}
            >{$t(
              'panel.limit.pointsTitle',
              pointCounts,
            )}</span
          ></span
        >{/if}
    </div>
    {#if !readonly}<div
        class="chart-tools"
        role="presentation"
        onkeydowncapture={(event) => {
          // A key held from saving the editor must not reopen it from the settings button.
          if (event.key === 'Enter' && event.repeat) event.preventDefault();
        }}
      >
        {#if range}<Button
            class="chart-reset"
            kind="ghost"
            size="small"
            icon={Reset}
            aria-pressed={undefined}
            hideTooltip
            title={$t('panel.toolbar.resetZoom')}
            iconDescription={$t('panel.toolbar.resetZoom')}
            portalTooltip
            on:click={() => {
              range = null;
              container
                .querySelector<HTMLButtonElement>('.chart-expand')
                ?.focus({ preventScroll: true });
            }}
          />{/if}
        <Button
          kind="ghost"
          size="small"
          class="chart-expand"
          icon={expanded ? Minimize : Maximize}
          aria-pressed={undefined}
          hideTooltip
          title={expanded ? $t('panel.toolbar.exitFullScreen') : $t('panel.toolbar.expand')}
          iconDescription={expanded ? $t('panel.toolbar.exitFullScreen') : $t('panel.toolbar.expand')}
          on:click={() => (expanded = !expanded)}
        /><Button
          kind="ghost"
          size="small"
          class="chart-settings"
          icon={Settings}
          aria-pressed={undefined}
          hideTooltip
          title={$t('panel.toolbar.settings')}
          iconDescription={$t('panel.toolbar.settings')}
          on:click={onedit}
        /><!-- In a portal, so a section whose pages scroll does not clip it; in place at full
        screen, whose top layer would cover a portal. --><OverflowMenu
          size="sm"
          flipped
          portalMenu={!expanded}
          menuOptionsClass="panel-actions-menu"
          title={$t('panel.menu.label')}
          aria-label={$t('panel.menu.label')}
          iconDescription={$t('panel.menu.label')}
          ><OverflowMenuItem text={$t('panel.menu.duplicate')} on:click={onduplicate} />{#if oncopy}<OverflowMenuItem
              text={$t('panel.menu.copyToReport')}
              on:click={oncopy}
            />{/if}<OverflowMenuItem
            text={$t('panel.menu.moveToFirst')}
            disabled={position === 0}
            on:click={(event) => onmove(-position, event.detail.detail === 0)}
          /><OverflowMenuItem
            text={$t('panel.menu.moveEarlier')}
            disabled={position === 0}
            on:click={(event) => onmove(-1, event.detail.detail === 0)}
          /><OverflowMenuItem
            text={$t('panel.menu.moveLater')}
            disabled={position === count - 1}
            on:click={(event) => onmove(1, event.detail.detail === 0)}
          /><OverflowMenuItem
            text={$t('panel.menu.moveToLast')}
            disabled={position === count - 1}
            on:click={(event) => onmove(count - 1 - position, event.detail.detail === 0)}
          />{#if exportable}<OverflowMenuItem
              hasDivider
              disabled={cells && gridState.count > panelLimits.cells.export}
              text={cells && gridState.count > panelLimits.cells.export
                ? $t('panel.menu.exportPngLimit', { limit: panelLimits.cells.export })
                : $t('panel.menu.exportPng')}
              on:click={async () => {
                const url = await renderer?.exportImage?.();
                if (url) {
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = (panel.title || panel.metric).replaceAll('/', '_') + '.png';
                  a.click();
                }
              }}
            />{/if}{#if plugin?.dataKind !== 'media' && !occupancyPanel}<OverflowMenuItem
              hasDivider={!exportable}
              text={$t('panel.menu.exportCsv')}
              disabled={!data}
              on:click={exportCSV}
            />{/if}{#if removable}<OverflowMenuItem
              hasDivider
              text={$t('panel.menu.delete')}
              danger
              on:click={onremove}
            />{/if}</OverflowMenu
        >
      </div>{/if}
  </div>
  <!-- svelte-ignore a11y_no_static_element_interactions (Keys from the grid's tiles bubble here; each tile is the focusable control.) -->
  <div
    class="plot"
    class:has-cell-toolbar={cellToolbar || mediaToolbar}
    onkeydown={plotKey}
    use:watchShownRun
  >
    <div class="chart-area" bind:this={plotArea}><div class="chart-canvas" bind:this={plot}></div></div>
    {#if cellToolbar || mediaToolbar}<div class="cell-toolbar">
        <span class="cell-count"
          >{cellToolbar
            ? $t(grouped ? 'panel.cell.countGrouped' : 'panel.cell.count', {
                count: gridState.count,
              })
            : mediaCount.shown < mediaCount.total
              ? $t('media.toolbar.countTruncated', mediaCount)
              : $t('media.toolbar.count', { count: mediaCount.shown })}</span
        >
        {#if mediaToolbar && mediaAcross === 'runs' && xValues.length}{@const stepAxis =
            mediaAxis === '_step'}<div class="media-step">
            <Button
              kind="ghost"
              size="small"
              icon={ChevronLeft}
              hideTooltip
              title={$t(stepAxis ? 'media.toolbar.previousStep' : 'media.toolbar.previousValue')}
              iconDescription={$t(
                stepAxis ? 'media.toolbar.previousStep' : 'media.toolbar.previousValue',
              )}
              disabled={positionIndex <= 0}
              on:click={() => choosePosition(positionIndex - 1)}
            />{#if plotWidth >= 280}<div
                class="media-step-slider"
                onkeydowncapture={sliderKey}
                onpointerdowncapture={sliderPress}
                bind:clientWidth={sliderWidth}
              >
                {#if sliderTicks.length}<div class="media-step-ticks" aria-hidden="true">
                    {#each sliderTicks as at, index (index)}<span style:left="{at}%"></span>{/each}
                  </div>{/if}
                <Slider
                  labelText={axisName(mediaAxis, $t)}
                  hideLabel
                  hideTextInput
                  fullWidth
                  min={sliderRange.min}
                  max={sliderRange.max}
                  step={sliderRange.step}
                  disabled={xValues.length < 2}
                  formatValue={() => axisPosition(mediaAxis, positionShown, $t, $locale)}
                  bind:value={
                    () => positionShown,
                    (value) => {
                      const index = sliding ? nearestIndex(xValues, Number(value)) : -1;
                      if (index >= 0) draggedPosition = xValues[index];
                    }
                  }
                  on:change={() => {
                    if (draggedPosition !== undefined)
                      choosePosition(xValues.indexOf(draggedPosition));
                    sliding = false;
                  }}
                />
              </div>{/if}<Button
              kind="ghost"
              size="small"
              icon={ChevronRight}
              hideTooltip
              title={$t(stepAxis ? 'media.toolbar.nextStep' : 'media.toolbar.nextValue')}
              iconDescription={$t(stepAxis ? 'media.toolbar.nextStep' : 'media.toolbar.nextValue')}
              disabled={positionIndex >= xValues.length - 1}
              on:click={() => choosePosition(positionIndex + 1)}
            /><span class="media-step-label"
              >{axisPosition(mediaAxis, positionShown, $t, $locale)}</span
            >{#if mediaPosition !== undefined}<Button
                kind="ghost"
                size="small"
                on:click={() => mediaPositions.set(positionKey, undefined)}
                >{$t('media.toolbar.latest')}</Button
              >{/if}
          </div>{:else if mediaToolbar && mediaAcross === 'steps' && fetchRuns.length}<div
            class="media-run"
          >
            <Select
              size="sm"
              hideLabel
              labelText={$t('media.toolbar.run')}
              selected={mediaRun?.id}
              on:change={(event) =>
                mediaRuns.set(sessionKeys.panel, (event.target as HTMLSelectElement).value)}
              >{#each fetchRuns as run (run.id)}<SelectItem
                  value={run.id}
                  text={run.display_name}
                />{/each}</Select
            >
          </div>{/if}
        <!-- Narrow panels keep the size in panel settings; media panels need room for steps. -->
        {#if (cellToolbar || (tiled && plotSettings.layout !== 'coverflow')) && plotWidth >= (mediaToolbar ? 800 : 480)}<div
            class="cell-size"
          >
            <Button
              kind="ghost"
              size="small"
              icon={ZoomOut}
              hideTooltip
              title={$t('panel.cell.smaller')}
              iconDescription={$t('panel.cell.smaller')}
              disabled={sizeShown <= panelLimits.itemSize.min}
              on:click={() => commitSize(sizeShown - 40)}
            /><Slider
              labelText={$t('panelSettings.display.itemSize.label')}
              hideLabel
              hideTextInput
              min={panelLimits.itemSize.min}
              max={panelLimits.itemSize.max}
              step={panelLimits.itemSize.step}
              value={draggedSize ?? sizeShown}
              on:input={(event) => (draggedSize = Number(event.detail))}
              on:change={(event) => commitSize(Number(event.detail))}
            /><Button
              kind="ghost"
              size="small"
              icon={ZoomIn}
              hideTooltip
              title={$t('panel.cell.larger')}
              iconDescription={$t('panel.cell.larger')}
              disabled={sizeShown >= panelLimits.itemSize.max}
              on:click={() => commitSize(sizeShown + 40)}
            />
          </div>{/if}
        <span class="bx--visually-hidden" aria-live="polite">{announcement}</span>
      </div>{/if}
    {#if renderError || status || focusedEmpty}<div class="chart-status" role="status">
        {$t(renderError || status || 'panel.empty.noData')}
      </div>{/if}
  </div>
  {#if !expanded && !readonly && onresizestart}{#each corners as side (side)}<button
        class="panel-corner"
        class:left={side === 'left'}
        class:near={near === side}
        aria-label={$t(resizeLabel)}
        aria-describedby="panel-resize-help"
        aria-hidden={side === corners[0] ? undefined : 'true'}
        tabindex={side === corners[0] ? undefined : -1}
        title={$t('panel.resize')}
        onpointerdown={(event) => onresizestart(event, side)}
        onkeydown={(event) => onresizekey?.(event, side)}
      ></button>{/each}{/if}
</article>
