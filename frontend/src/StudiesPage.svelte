<script lang="ts">
  // A project's studies (docs/guides/ledger.md): multi-arm investigations, each comparing its
  // arms with one baseline run. The list sits beside the open study's dossier, read top down:
  // the hypothesis and current state with the claims distilled from it, the live arms and
  // queued plans with their changes, pinned metrics and verdicts, the report's panels over the
  // shown arms, and its notes, which embed panels and link runs, claims and studies. `?study=<id>` opens a study, `?status=` picks the status tab, and
  // `?new=1&runs=` opens the new-study form with those runs attached.
  import { onMount, tick, untrack } from 'svelte';
  import {
    Accordion,
    AccordionItem,
    Button,
    ContentSwitcher,
    InlineNotification,
    Modal,
    OverflowMenu,
    OverflowMenuItem,
    RadioButton,
    RadioButtonGroup,
    Select,
    SelectItem,
    Switch,
    Tag,
    TextArea,
    TextInput,
  } from 'carbon-components-svelte';
  import Add from 'carbon-icons-svelte/lib/Add.svelte';
  import ArrowLeft from 'carbon-icons-svelte/lib/ArrowLeft.svelte';
  import ChartLine from 'carbon-icons-svelte/lib/ChartLine.svelte';
  import Checkmark from 'carbon-icons-svelte/lib/Checkmark.svelte';
  import CheckmarkFilled from 'carbon-icons-svelte/lib/CheckmarkFilled.svelte';
  import ChevronDown from 'carbon-icons-svelte/lib/ChevronDown.svelte';
  import Close from 'carbon-icons-svelte/lib/Close.svelte';
  import DecisionTree from 'carbon-icons-svelte/lib/DecisionTree.svelte';
  import Edit from 'carbon-icons-svelte/lib/Edit.svelte';
  import Filter from 'carbon-icons-svelte/lib/Filter.svelte';
  import Roadmap from 'carbon-icons-svelte/lib/Roadmap.svelte';
  import Settings from 'carbon-icons-svelte/lib/Settings.svelte';
  import Time from 'carbon-icons-svelte/lib/Time.svelte';
  import TrashCan from 'carbon-icons-svelte/lib/TrashCan.svelte';
  import MarkdownIt from 'markdown-it';
  import PageRail from './PageRail.svelte';
  import ContextPopover from './ContextPopover.svelte';
  import SidebarResize from './SidebarResize.svelte';
  import Choice from './Choice.svelte';
  import ListSortControl from './ListSortControl.svelte';
  import { readSort, syncSortParam, timeComparator } from './list-sort';
  import RunName from './RunName.svelte';
  import RunStateTag from './RunStateTag.svelte';
  import ReportPanelEditor from './ReportPanelEditor.svelte';
  import ReportPanels from './ReportPanels.svelte';
  import { buildRefIndex, embeddedIds, linkify, markdownEnv, splitEmbeds } from './report-markdown';
  import { defaultStudyPanels, storable, type ReportPanel } from './report-panels';
  import { pageURL } from './routes';
  import { loadWidth } from './sidebar-width';
  import { runColors } from './run-name';
  import { runFocus, setHoveredRuns } from './hover';
  import { api, ApiError, apiMessage, tool } from './api';
  import { t, number, date, dateMinute, type Message, type MessageKey } from './i18n';
  import { filterChoice, interceptLink, resultCount, runChoices, runURL, slug } from './ui';
  import {
    formatMetric,
    shortKey,
    verdictLabels,
    type Claim,
    type ConfigChanges,
    type Json,
    type MetricOption,
    type Plan,
    type StudyDelta,
    type StudyArm,
    type StudyDetail,
    type StudyLink,
    type StudyOutcome,
    type StudyPriority,
    type StudyStatus,
    type StudySummary,
  } from './lineage-graph';
  import type { Plugin, Run } from './types';

  let {
    project,
    runs,
    revision,
    plugins,
    dark,
    rail,
    narrow = false,
    onRun,
    onCompare,
    onLineage,
    onPage,
  }: {
    project: string;
    runs: Run[];
    /** Changes whenever a run of the project changes; the studies reload after it settles. */
    revision: number;
    plugins: Plugin[];
    dark: boolean;
    /** The header rail for the page's controls (PageRail.svelte). */
    rail?: HTMLElement;
    /** A phone-width window: filters move into a popover and buttons show as icons. */
    narrow?: boolean;
    onRun: (run: Run, tab?: string) => void;
    /** Opens the workspace with exactly these runs shown. */
    onCompare: (ids: string[]) => void;
    /** Opens the Lineage page on these runs. */
    onLineage: (ids: string[]) => void;
    onPage: (page: string, params?: Record<string, string>) => void;
  } = $props();

  const markdown = new MarkdownIt({ html: false, linkify: true, breaks: false });
  const runById = $derived(new Map(runs.map((run) => [run.id, run])));
  const prefix = untrack(() => project + '/');
  const shortId = (id: string) => (id.startsWith(prefix) ? id.slice(prefix.length) : id);
  const statuses: StudyStatus[] = ['active', 'backlog', 'parked', 'concluded'];
  const statusLabels: Record<StudyStatus, MessageKey> = {
    active: 'studies.status.active',
    backlog: 'studies.status.backlog',
    parked: 'studies.status.parked',
    concluded: 'studies.status.concluded',
  };
  const outcomeLabels: Record<StudyOutcome, MessageKey> = {
    adopted: 'studies.outcome.adopted',
    ruled_out: 'studies.outcome.ruledOut',
    inconclusive: 'studies.outcome.inconclusive',
  };
  const priorityLabels: Record<StudyPriority, MessageKey> = {
    high: 'studies.priority.high',
    medium: 'studies.priority.medium',
    low: 'studies.priority.low',
  };
  const kindLabels: Record<StudyLink['kind'], MessageKey> = {
    run: 'studies.waits.kind.run',
    plan: 'studies.waits.kind.plan',
    study: 'studies.waits.kind.study',
    claim: 'studies.waits.kind.claim',
  };
  const priorities: StudyPriority[] = ['high', 'medium', 'low'];
  const outcomes: StudyOutcome[] = ['adopted', 'ruled_out', 'inconclusive'];
  const linkKinds: StudyLink['kind'][] = ['run', 'plan', 'study', 'claim'];
  // Pill tones are Carbon tag colors.
  const outcomeTone = (outcome: StudyOutcome | null) =>
    outcome === 'adopted' ? 'green' : outcome === 'ruled_out' ? 'red' : 'gray';
  const statusTones: Record<StudyStatus, string> = {
    active: 'blue',
    backlog: 'gray',
    parked: 'warm-gray',
    concluded: 'cool-gray',
  };
  const verdictTones: Record<string, string> = {
    adopted: 'green',
    rejected: 'red',
    running: 'blue',
  };

  // The list: every study of the project, filtered here by status tab, area and search.
  const params = new URL(location.href).searchParams;
  let studies = $state<StudySummary[] | null>(null),
    error = $state<Message>(''),
    areas = $state<string[]>([]),
    settings = $state<{
      metric: string;
      goal: 'max' | 'min';
      scale: number | null;
      progressKey: string;
    } | null>(null),
    // `?status=` picks the tab on load, as the Plans page's ready-backlog link does.
    tab = $state<StudyStatus>(
      statuses.find((status) => status === params.get('status')) ?? 'active',
    ),
    // null: every area; '': studies without one.
    area = $state<string | null>(null),
    search = $state(''),
    // `?sort=` orders the list by when each study was last modified or created.
    sort = $state(readSort(params.get('sort'))),
    open = $state(params.get('study') || '');
  let layout = $state<HTMLElement>(),
    listWidth = $state(loadWidth('studies-list'));

  // Names of runs, claims and studies in the summary, decision and notes link to them
  // (report-markdown.ts); followReference opens them in place.
  linkify(markdown, () => refs, {
    href: (kind, id) =>
      pageURL(project, kind === 'claim' ? 'knowledge' : 'studies') +
      (kind === 'claim' ? '?claim=' : '?study=') +
      encodeURIComponent(id),
  });
  let claimIds = $state<string[]>([]);
  const refs = $derived(
    buildRefIndex(
      runs,
      claimIds,
      (studies ?? []).map((study) => study.id),
      (run) => runURL(run),
    ),
  );

  /** The project's claim IDs, which the study's text links to. */
  async function loadClaimIds() {
    try {
      claimIds = ((await tool('knowledge_list', { project })).claims ?? []).map(
        (claim: Claim) => claim.id,
      );
    } catch {
      // The IDs loaded before stay.
    }
  }
  // Only the latest request's answer is shown, so an older reload never replaces a newer one.
  let listRequest = 0;
  async function loadList() {
    const request = ++listRequest;
    try {
      const result = await tool('studies_list', { project });
      if (request !== listRequest) return;
      studies = result.studies;
      error = '';
    } catch (reason) {
      if (request === listRequest) error = apiMessage(reason);
    }
  }
  onMount(() => {
    tool('project_areas_get', { id: project }).then(
      (result) => (areas = result.areas ?? []),
      () => (areas = []),
    );
    void loadClaimIds();
    tool('project_lineage_settings_get', { id: project }).then(
      (result) => (settings = result),
      () => (settings = null),
    );
    void loadList().then(() => {
      const study = studies?.find((item) => item.id === open);
      if (study) {
        tab = study.status;
        void tick().then(() => rowOf(study.id)?.scrollIntoView({ block: 'nearest' }));
      }
    });
    if (params.get('new') === '1') {
      const attached = (params.get('runs') || '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id) => prefix + id);
      startNew(attached);
      const url = new URL(location.href);
      url.searchParams.delete('new');
      url.searchParams.delete('runs');
      history.replaceState(history.state, '', url);
    }
    // Plans start and studies change elsewhere without a run changing: refresh every thirty
    // seconds while the page is visible, unless a run change just did.
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefresh > 25_000)
        void refresh();
    }, 30_000);
    return () => clearInterval(timer);
  });
  let lastRefresh = 0,
    pending: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    lastRefresh = Date.now();
    // loadDetail reloads the list once the first load has given one.
    await Promise.all([open ? loadDetail(open) : null, !open || !studies ? loadList() : null]);
  }
  // A run changed (new history, a new state): refresh, at most every fifteen seconds.
  const refreshInterval = 15_000;
  let seenRevision = untrack(() => revision);
  $effect(() => {
    if (revision === seenRevision) return;
    seenRevision = revision;
    untrack(() => {
      if (pending) return;
      pending = setTimeout(
        () => {
          pending = undefined;
          void refresh();
        },
        Math.max(1000, lastRefresh + refreshInterval - Date.now()),
      );
    });
  });
  onMount(() => () => clearTimeout(pending));
  // The open study and the tab (unless Active) stay in the URL, so a reload or a link opens them.
  $effect(() => {
    const url = new URL(location.href),
      status = tab === 'active' ? '' : tab;
    if (
      (url.searchParams.get('study') || '') === open &&
      (url.searchParams.get('status') || '') === status
    )
      return;
    if (open) url.searchParams.set('study', open);
    else url.searchParams.delete('study');
    if (status) url.searchParams.set('status', status);
    else url.searchParams.delete('status');
    history.replaceState(history.state, '', url);
  });
  $effect(() => syncSortParam(sort));

  const counts = $derived(
    Object.fromEntries(
      statuses.map((status) => [
        status,
        (studies ?? []).filter((study) => study.status === status).length,
      ]),
    ) as Record<StudyStatus, number>,
  );
  const indexed = $derived(
    (studies ?? []).map((study) => ({
      study,
      text: [study.id, study.title, study.area, study.hypothesis, study.baseline_name ?? '']
        .join('\n')
        .toLowerCase(),
    })),
  );
  const shown = $derived.by(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean),
      compare = timeComparator(sort);
    const result = indexed
      .filter(
        ({ study, text }) =>
          study.status === tab &&
          (area === null || study.area === area) &&
          words.every((word) => text.includes(word)),
      )
      .map(({ study }) => study);
    return compare ? result.sort(compare) : result;
  });
  const inTab = $derived(counts[tab] ?? 0);

  // Keyboard: arrows move through the list and open each study; Home and End jump.
  const rowOf = (id: string) =>
    document.querySelector<HTMLElement>(`[data-study="${CSS.escape(id)}"]`);
  function select(id: string) {
    if (id === open) return;
    open = id;
    const study = studies?.find((item) => item.id === id);
    if (study && study.status !== tab) tab = study.status;
  }
  function openAt(index: number) {
    const study = shown[Math.max(0, Math.min(shown.length - 1, index))];
    if (!study) return;
    select(study.id);
    void tick().then(() => rowOf(study.id)?.focus());
  }
  function rowKey(event: KeyboardEvent, study: StudySummary) {
    const at = shown.indexOf(study);
    if (event.key === 'ArrowDown') openAt(at + 1);
    else if (event.key === 'ArrowUp') openAt(at - 1);
    else if (event.key === 'Home') openAt(0);
    else if (event.key === 'End') openAt(shown.length - 1);
    else if (event.key === 'Enter' || event.key === ' ') select(study.id);
    else return;
    event.preventDefault();
  }
  let filtersAnchor = $state<HTMLElement | null>(null);

  // The open study's dossier.
  let detail = $state<StudyDetail | null>(null),
    detailError = $state<Message>(''),
    // A save another client made first: the dossier offers to reload.
    conflict = $state(false),
    saving = $state(false),
    // Bumped when a save or verdict does not apply, so the selects show the stored values again.
    attempt = $state(0),
    loadedFor = '';
  let detailRequest = 0;
  /**
   * Loads a study; the study list and the claim IDs reload with it, so a claim or study made
   * since links in its text.
   */
  async function loadDetail(id: string) {
    loadedFor = id;
    const request = ++detailRequest;
    void loadClaimIds();
    // The page's first list load is its own, which opens a linked study's status tab.
    const listed = studies ? loadList() : null;
    try {
      const result: StudyDetail = await tool('study_get', { project, id });
      if (request === detailRequest) {
        detail = result;
        detailError = '';
      }
    } catch (reason) {
      if (request === detailRequest) detailError = apiMessage(reason);
    }
    await listed;
  }
  $effect(() => {
    const id = open;
    untrack(() => {
      if (id === (detail?.study.id ?? '') && id === loadedFor) return;
      detail = null;
      detailError = '';
      conflict = false;
      concluding = null;
      notesDraft = null;
      summaryDraft = null;
      changesOf = null;
      panelEditorOpen = false;
      hidden = loadHidden(id);
      if (id) void loadDetail(id);
      else loadedFor = '';
    });
  });
  const isConflict = (reason: unknown) =>
    reason instanceof ApiError && reason.code === 'STUDY_CONFLICT';
  /** Saves some fields of the open study against the version shown; reloads after. */
  async function saveFields(fields: Record<string, unknown>) {
    if (!detail) return false;
    saving = true;
    detailError = '';
    try {
      await tool('study_save', {
        project,
        id: detail.study.id,
        ...fields,
        version: detail.study.version,
      });
      await refresh();
      return true;
    } catch (reason) {
      if (isConflict(reason)) conflict = true;
      else detailError = apiMessage(reason);
      attempt++;
      return false;
    } finally {
      saving = false;
    }
  }
  async function reload() {
    conflict = false;
    await refresh();
    // A draft is kept and now saves over the version just loaded.
    if (notesDraft && detail) notesDraft.version = detail.study.version;
    if (summaryDraft && detail) summaryDraft.version = detail.study.version;
  }

  // Status: concluding asks for the outcome and the decision first.
  let concluding = $state<{ outcome: StudyOutcome | ''; decision: string } | null>(null);
  function changeStatus(next: StudyStatus) {
    if (!detail || next === detail.study.status) return;
    if (next === 'concluded') {
      concluding = { outcome: '', decision: detail.study.decision };
      void tick().then(() =>
        document.querySelector<HTMLElement>('.studies-conclude input[type=radio]')?.focus(),
      );
    } else void saveFields({ status: next });
  }
  async function conclude() {
    if (!concluding?.outcome) return;
    if (
      await saveFields({
        status: 'concluded',
        outcome: concluding.outcome,
        decision: concluding.decision,
      })
    )
      concluding = null;
  }

  // Arms: the baseline first, then the arms; attached diagnostics apart; queued plans after.
  const baseline = $derived(detail?.arms.find((arm) => arm.role === 'baseline') ?? null);
  const arms = $derived(detail?.arms.filter((arm) => arm.role === 'arm') ?? []);
  const evidence = $derived(detail?.arms.filter((arm) => arm.role === 'evidence') ?? []);
  const compared = $derived([...(baseline ? [baseline] : []), ...arms]);
  const metrics = $derived(detail?.metrics ?? []);
  const runOf = (arm: StudyArm): Run =>
    runById.get(arm.id) ??
    ({ id: arm.id, display_name: arm.display_name, state: arm.state } as unknown as Run);
  const openRun = (event: MouseEvent, id: string) => {
    const run = runById.get(id);
    if (run) interceptLink(event, () => onRun(run));
  };
  const hrefOf = (id: string) => {
    const run = runById.get(id);
    return run ? runURL(run) : undefined;
  };
  /** How a metric shows: the study's option, else the Lineage settings for their metric. */
  const optionOf = (metric: string): MetricOption | null =>
    detail?.study.metric_options[metric] ??
    (settings && metric === settings.metric
      ? { goal: settings.goal, scale: settings.scale, format: 'number' }
      : null);
  const value = (metric: string, number_: number | null | undefined) => {
    if (number_ === null || number_ === undefined) return '–';
    const option = optionOf(metric);
    return option?.format === 'percent'
      ? $number(number_, { style: 'percent', maximumFractionDigits: 1 })
      : formatMetric(number_, option?.scale ?? null, $number);
  };
  const signed = (metric: string, delta: number) =>
    (delta > 0 ? '+' : delta < 0 ? '−' : '±') + value(metric, Math.abs(delta));
  /** Better or worse than the baseline, for a metric whose goal is known. */
  const deltaClass = (metric: string, delta: number) => {
    const goal = optionOf(metric)?.goal;
    return delta && goal ? (delta > 0 === (goal !== 'min') ? 'better' : 'worse') : '';
  };
  const compact = (update: number) =>
    $number(update, { notation: 'compact', maximumFractionDigits: 1 });
  const deltaTitle = (metric: string, delta: StudyDelta) =>
    delta.at === null
      ? $t('studies.arms.deltaRecent', { baseline: value(metric, delta.baseline) })
      : $t('studies.arms.deltaMatched', {
          baseline: value(metric, delta.baseline),
          update: $number(delta.at),
        });
  // Pinned metric keys are long paths that share most of their parts: the column headers keep
  // the parts that tell them apart and the last meaningful one, such as
  // `audit/arrival_d025_30m/navigation/exact_success/rate` → `arrival_d025_30m · exact_success`.
  const genericLeaves = new Set(['rate', 'mean', 'avg', 'average', 'value']);
  function metricLabels(names: string[]) {
    const parts = names.map((name) => {
      const segments = name.split('/').filter(Boolean);
      while (segments.length > 2 && genericLeaves.has(segments.at(-1)!.toLowerCase()))
        segments.pop();
      return segments;
    });
    const shortest = Math.min(...parts.map((segments) => segments.length));
    let head = 0,
      tail = 0;
    if (names.length > 1) {
      while (head < shortest - 1 && parts.every((segments) => segments[head] === parts[0][head]))
        head++;
      while (
        tail < shortest - 1 - head &&
        parts.every((segments) => segments.at(-1 - tail) === parts[0].at(-1 - tail))
      )
        tail++;
    } else if (shortest > 1) {
      head = shortest > 2 ? 1 : 0;
      tail = shortest - head - 1;
    }
    // Paths of one shape keep only the parts that differ and their last part, so
    // `…/arrival_d025_30m/navigation/exact_success` and `…/latched_box40/navigation/arrival`
    // read `arrival_d025_30m · exact_success` and `latched_box40 · arrival`.
    const shaped = names.length > 1 && parts.every((segments) => segments.length === parts[0].length);
    const labels = parts.map((segments) =>
      shaped
        ? segments
            .filter(
              (segment, index) =>
                index >= head &&
                (index === segments.length - 1 || parts.some((other) => other[index] !== segment)),
            )
            .join(' · ')
        : [segments.slice(head, segments.length - tail).join('/'), tail ? segments.at(-1) : '']
            .filter(Boolean)
            .join(' · '),
    );
    const usable = labels.every(Boolean) && new Set(labels).size === labels.length;
    return new Map(names.map((name, index) => [name, usable ? labels[index] : name]));
  }
  const metricLabel = $derived(metricLabels(metrics));
  /** A config value in one line: strings as they are, anything else as JSON. */
  const configValue = (item: Json | undefined) =>
    item === undefined ? '–' : typeof item === 'string' ? item : JSON.stringify(item);

  // Verdicts are the run's `verdict:*` tags, as elsewhere (lineage nodes read them).
  type VerdictChoice = '' | 'running' | 'adopted' | 'rejected';
  const verdictTags = ['verdict:adopted', 'verdict:rejected', 'verdict:running'];
  async function setVerdict(arm: StudyArm, next: VerdictChoice) {
    detailError = '';
    try {
      await tool('run_metadata_update', {
        id: arm.id,
        removeTags: verdictTags.filter((tag) => tag !== 'verdict:' + next),
        ...(next ? { addTags: ['verdict:' + next] } : {}),
      });
      await loadDetail(open);
    } catch (reason) {
      detailError = apiMessage(reason);
    }
    // A verdict the reload does not show (a failed call, or one the run's lineage block still
    // gives) puts the menu back to the stored value.
    if ((detail?.arms.find((other) => other.id === arm.id)?.verdict ?? '') !== next) attempt++;
  }
  const verdictChoices: { value: VerdictChoice; label: MessageKey }[] = [
    { value: '', label: 'studies.verdict.none' },
    { value: 'running', label: verdictLabels.running },
    { value: 'adopted', label: verdictLabels.adopted },
    { value: 'rejected', label: verdictLabels.rejected },
  ];
  const verdictLabel = (verdict: string | null) =>
    $t(
      verdict && Object.hasOwn(verdictLabels, verdict)
        ? verdictLabels[verdict as keyof typeof verdictLabels]
        : 'studies.verdict.none',
    );

  // Arm visibility: arms unticked here stay in the table but leave the chart. Kept per study in
  // this browser only.
  let hidden = $state<Set<string>>(new Set());
  const hiddenKey = (id: string) => `randl:study-hidden:${project}:${id}`;
  function loadHidden(id: string): Set<string> {
    if (!id) return new Set();
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(hiddenKey(id)) ?? '[]');
      return new Set(
        Array.isArray(stored) ? stored.filter((item) => typeof item === 'string') : [],
      );
    } catch {
      return new Set();
    }
  }
  function setHidden(next: Set<string>) {
    hidden = next;
    try {
      if (next.size) localStorage.setItem(hiddenKey(open), JSON.stringify([...next]));
      else localStorage.removeItem(hiddenKey(open));
    } catch {
      // Storage may be unavailable; the choice then lasts until the study closes.
    }
  }
  function showArm(id: string, on: boolean) {
    const next = new Set(hidden);
    if (on) next.delete(id);
    else next.add(id);
    setHidden(next);
  }
  const rejected = $derived(
    compared.filter((arm) => arm.verdict === 'rejected').map((arm) => arm.id),
  );
  const hidingRejected = $derived(
    rejected.length > 0 &&
      hidden.size === rejected.length &&
      rejected.every((id) => hidden.has(id)),
  );

  // Hovering a row focuses its run in the charts; a run focused elsewhere highlights its row.
  onMount(() => () => setHoveredRuns('study-arms', []));
  const focused = $derived(
    $runFocus && $runFocus.source !== 'study-arms' ? new Set($runFocus.ids) : null,
  );

  // An arm's config changes, against its parent arm when it has one, else the baseline.
  let changesOf = $state<{ anchor: HTMLElement; id: string; vs: 'parent' | 'baseline' } | null>(
    null,
  );
  const changesArm = $derived(
    changesOf ? (detail?.arms.find((arm) => arm.id === changesOf!.id) ?? null) : null,
  );
  const changeSet = (arm: StudyArm, vs: 'parent' | 'baseline'): ConfigChanges =>
    (vs === 'parent' && arm.parent_changes) || arm.changes;
  function openChanges(event: MouseEvent, arm: StudyArm) {
    const anchor = event.currentTarget as HTMLElement;
    changesOf =
      changesOf?.id === arm.id
        ? null
        : { anchor, id: arm.id, vs: arm.parent_changes ? 'parent' : 'baseline' };
  }
  /** Splits a message around its `{name}` value, so a link can stand in its place. */
  const around = (message: string) => message.split('\u0000');

  // Attaching runs and diagnostics by hand; detaching them from a row's menu.
  let attach = $state<{ run: string; note: string; error: Message } | null>(null);
  const attachItems = $derived(
    runChoices(runs.filter((run) => !detail?.arms.some((arm) => arm.id === run.id))),
  );
  async function attachRun() {
    if (!detail || !attach?.run) return;
    saving = true;
    try {
      await tool('study_attach', {
        project,
        id: detail.study.id,
        runs: [attach.run],
        ...(attach.note.trim() ? { note: attach.note.trim() } : {}),
      });
      attach = null;
      await refresh();
    } catch (reason) {
      if (attach) attach.error = apiMessage(reason);
    } finally {
      saving = false;
    }
  }
  async function detach(arm: StudyArm) {
    if (!detail) return;
    detailError = '';
    try {
      await tool('study_attach', { project, id: detail.study.id, runs: [arm.id], remove: true });
      await refresh();
    } catch (reason) {
      detailError = apiMessage(reason);
    }
  }

  // The report's panels (docs/guides/ledger.md): the study's own, else one line chart per pinned
  // metric. A panel without runs of its own draws the baseline and the shown arms; the notes
  // embed some with `::panel[ID]` lines and the rest sit above them.
  const lineChart = $derived(plugins.find((plugin) => plugin.id === 'line' && plugin.enabled));
  const chartRuns = $derived(
    compared
      .filter((arm) => !hidden.has(arm.id))
      .map((arm) => runById.get(arm.id))
      .filter((run): run is Run => !!run),
  );
  const candidateRuns = $derived(
    (detail?.arms ?? []).map((arm) => runById.get(arm.id)).filter((run): run is Run => !!run),
  );
  const usingDefaults = $derived(!detail?.study.panels.length);
  const defaultPanels = $derived(lineChart ? defaultStudyPanels(metrics, settings) : []);
  const reportPanels = $derived(usingDefaults ? defaultPanels : detail!.study.panels);
  const notesChunks = $derived(detail ? splitEmbeds(detail.study.notes) : []);
  // Rendered chunk by chunk, so reference-style links resolve across embed lines.
  const notesEnv = $derived(markdownEnv(markdown, notesChunks));
  const gridIds = $derived.by(() => {
    const embedded = detail ? embeddedIds(detail.study.notes) : new Set<string>();
    return reportPanels.filter((panel) => !embedded.has(panel.id)).map((panel) => panel.id);
  });
  let panelEditorOpen = $state(false),
    editingPanel = $state<ReportPanel | null>(null);
  function editPanel(panel: ReportPanel | null) {
    editingPanel = panel;
    panelEditorOpen = true;
  }
  /**
   * One panel write of this page, made while the study was at `version`; the version after it.
   * Panel writes have no version check, so an open draft begun on `version` moves on with a
   * write that made exactly the next version: only a change made elsewhere makes it conflict.
   */
  async function panelWrite(
    name: 'study_panel_save' | 'study_panel_remove',
    args: { id: string; panel: ReportPanel | string; position?: number },
    version: number,
  ): Promise<number> {
    const result = await tool(name, { project, ...args }),
      next = result.study?.version;
    if (typeof next !== 'number') return version;
    if (result.status === 'updated' && next === version + 1) {
      if (notesDraft?.study === args.id && notesDraft.version === version) notesDraft.version = next;
      if (summaryDraft?.study === args.id && summaryDraft.version === version) summaryDraft.version = next;
      if (draft?.version === version && draft.id === args.id) draft.version = next;
    }
    return next;
  }
  /**
   * Saves one panel; a study showing the default charts stores them first, so they stay, a
   * changed one in its own place.
   */
  async function savePanel(panel: ReportPanel, position?: number) {
    if (!detail) return;
    const id = detail.study.id,
      place = usingDefaults ? defaultPanels.findIndex((item) => item.id === panel.id) : -1;
    let version = detail.study.version;
    if (usingDefaults)
      for (const fallback of defaultPanels)
        if (fallback.id !== panel.id)
          version = await panelWrite(
            'study_panel_save',
            { id, panel: storable(fallback) },
            version,
          );
    position ??= place >= 0 ? place : undefined;
    await panelWrite(
      'study_panel_save',
      { id, panel: storable(panel), ...(position === undefined ? {} : { position }) },
      version,
    );
    await loadDetail(id);
  }
  /** Removes one panel; removing a default chart stores the others. */
  async function removePanel(panelId: string) {
    if (!detail) return;
    const id = detail.study.id;
    let version = detail.study.version;
    if (usingDefaults)
      for (const fallback of defaultPanels)
        if (fallback.id !== panelId)
          version = await panelWrite(
            'study_panel_save',
            { id, panel: storable(fallback) },
            version,
          );
    if (!usingDefaults) await panelWrite('study_panel_remove', { id, panel: panelId }, version);
    await loadDetail(id);
  }
  /** Opens references in the study's text in place: runs, claims and studies. */
  function followReference(event: MouseEvent) {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[data-ref-kind]');
    if (!link) return;
    const id = link.dataset.refId ?? '',
      run = runById.get(id);
    if (link.dataset.refKind === 'run' && !run) return;
    interceptLink(event, () => {
      if (run) onRun(run);
      else if (link.dataset.refKind === 'claim') onPage('knowledge', { claim: id });
      else if (link.dataset.refKind === 'study') select(id);
    });
  }
  let metricsAnchor = $state<HTMLElement | null>(null),
    metricNames = $state<string[]>([]);
  async function openMetrics(event: MouseEvent) {
    metricsAnchor = metricsAnchor ? null : (event.currentTarget as HTMLElement);
    if (!metricsAnchor || !detail) return;
    try {
      const ids = detail.arms.map((arm) => arm.id).filter((id) => runById.has(id));
      metricNames = ids.length ? ((await api('/api/metrics', { runs: ids })).metrics ?? []) : [];
    } catch {
      metricNames = [];
    }
  }
  /** Pins or unpins a metric; an unpinned study shows the project metric, kept on first pin. */
  function pinMetric(metric: string, on: boolean) {
    if (!detail) return;
    const current = detail.study.metrics.length ? detail.study.metrics : metrics;
    const next = on
      ? [...current.filter((item) => item !== metric), metric].slice(0, 4)
      : current.filter((item) => item !== metric);
    // An unpinned metric's display option goes with it.
    const options = { ...detail.study.metric_options };
    delete options[metric];
    void saveFields({
      metrics: next,
      ...(on || !(metric in detail.study.metric_options) ? {} : { metric_options: options }),
    });
  }
  type FormatChoice = 'number' | 'percent' | 'scale';
  const formatOf = (option: MetricOption | null): FormatChoice =>
    option?.format === 'percent' ? 'percent' : option?.scale ? 'scale' : 'number';
  /** Changes how a metric shows; the whole option map is saved. */
  function setMetricOption(metric: string, patch: MetricOption) {
    if (!detail) return;
    const next: MetricOption = { ...optionOf(metric), ...patch };
    if (!next.goal) delete next.goal;
    if (!next.scale) delete next.scale;
    void saveFields({ metric_options: { ...detail.study.metric_options, [metric]: next } });
  }
  function setFormat(metric: string, choice: FormatChoice) {
    setMetricOption(
      metric,
      choice === 'scale'
        ? { format: 'number', scale: optionOf(metric)?.scale || settings?.scale || 100 }
        : { format: choice, scale: null },
    );
  }

  // Notes: edited in place against the version shown when editing began.
  let notesDraft = $state<{ study: string; text: string; version: number } | null>(null),
    notesError = $state<Message>('');
  function editNotes() {
    if (!detail) return;
    notesError = '';
    notesDraft = { study: detail.study.id, text: detail.study.notes, version: detail.study.version };
    void tick().then(() =>
      document.querySelector<HTMLTextAreaElement>('.studies-notes textarea')?.focus(),
    );
  }
  async function saveNotes() {
    if (!detail || !notesDraft) return;
    saving = true;
    notesError = '';
    try {
      await tool('study_save', {
        project,
        id: detail.study.id,
        notes: notesDraft.text,
        version: notesDraft.version,
      });
      notesDraft = null;
      await refresh();
    } catch (reason) {
      if (isConflict(reason)) conflict = true;
      else notesError = apiMessage(reason);
    } finally {
      saving = false;
    }
  }

  // The current state: the summary at the top, edited in place like the notes.
  let summaryDraft = $state<{ study: string; text: string; version: number } | null>(null),
    summaryError = $state<Message>('');
  function editSummary() {
    if (!detail) return;
    summaryError = '';
    summaryDraft = { study: detail.study.id, text: detail.study.summary, version: detail.study.version };
    void tick().then(() =>
      document.querySelector<HTMLTextAreaElement>('.studies-summary-edit textarea')?.focus(),
    );
  }
  async function saveSummary() {
    if (!detail || !summaryDraft) return;
    saving = true;
    summaryError = '';
    try {
      await tool('study_save', {
        project,
        id: detail.study.id,
        summary: summaryDraft.text,
        version: summaryDraft.version,
      });
      summaryDraft = null;
      await refresh();
    } catch (reason) {
      if (isConflict(reason)) conflict = true;
      else summaryError = apiMessage(reason);
    } finally {
      saving = false;
    }
  }

  // Waits-on items open where they live: runs, plans, studies here, claims in Knowledge.
  function openLink(item: StudyLink) {
    if (item.kind === 'run') {
      const run =
        runById.get(item.id) ??
        runById.get(prefix + item.id) ??
        runs.find((other) => other.display_name === item.id);
      if (run) onRun(run);
    } else if (item.kind === 'plan') onPage('plans', { plan: item.id });
    else if (item.kind === 'study') select(item.id);
    else onPage('knowledge', { claim: item.id });
  }
  function distill() {
    if (!detail) return;
    onPage('knowledge', {
      new: '1',
      study: detail.study.id,
      ...(detail.study.area ? { area: detail.study.area } : {}),
      ...(arms.length ? { cite: arms.map((arm) => shortId(arm.id)).join(',') } : {}),
    });
  }
  const comparedIds = $derived(compared.map((arm) => arm.id).filter((id) => runById.has(id)));

  // The study form: a new study, or the details of the open one.
  type Draft = {
    id: string;
    idEdited: boolean;
    title: string;
    area: string;
    status: StudyStatus;
    priority: StudyPriority;
    hypothesis: string;
    summary: string;
    baseline: string;
    metrics: string;
    waits_on: StudyLink[];
    runs: string[];
    version: number | null;
  };
  let draft = $state<Draft | null>(null),
    draftError = $state<Message>('');
  function startNew(attached: string[] = []) {
    draftError = '';
    draft = {
      id: '',
      idEdited: false,
      title: '',
      area: area ?? '',
      status: tab === 'concluded' ? 'backlog' : tab,
      priority: 'medium',
      hypothesis: '',
      summary: '',
      baseline: attached[0] ?? '',
      metrics: '',
      waits_on: [],
      runs: attached,
      version: null,
    };
  }
  function editDetails() {
    if (!detail) return;
    const study = detail.study;
    draftError = '';
    draft = {
      id: study.id,
      idEdited: true,
      title: study.title,
      area: study.area,
      status: study.status,
      priority: study.priority,
      hypothesis: study.hypothesis,
      summary: study.summary,
      baseline: study.baseline ?? '',
      metrics: study.metrics.join(', '),
      waits_on: study.waits_on.map((item) => ({ ...item })),
      runs: [],
      version: study.version,
    };
    void loadLinkChoices();
  }
  // What a study may wait on: the project's plans, studies and claims, loaded for the form.
  let linkChoices = $state<{ plans: Plan[]; claims: Claim[] }>({ plans: [], claims: [] });
  async function loadLinkChoices() {
    const [plans, claims] = await Promise.allSettled([
      tool('plans_list', { project }),
      tool('knowledge_list', { project }),
    ]);
    linkChoices = {
      plans: plans.status === 'fulfilled' ? plans.value.plans : [],
      claims: claims.status === 'fulfilled' ? claims.value.claims : [],
    };
  }
  const linkItems = (kind: StudyLink['kind']) =>
    kind === 'run'
      ? runChoices(runs)
      : kind === 'plan'
        ? linkChoices.plans.map((plan) => ({ id: plan.id, text: plan.name }))
        : kind === 'study'
          ? (studies ?? [])
              .filter((study) => study.id !== draft?.id)
              .map((study) => ({ id: study.id, text: study.title }))
          : linkChoices.claims.map((claim) => ({ id: claim.id, text: claim.title }));
  const draftMetrics = (text: string) => [
    ...new Set(
      text
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
  const validDraft = $derived(
    !!draft && !!draft.title.trim() && draftMetrics(draft.metrics).length <= 4,
  );
  async function saveDraft() {
    if (!draft || !validDraft) return;
    saving = true;
    draftError = '';
    const id =
      draft.version === null
        ? draft.id.trim() || slug(draft.title) || 'study-' + crypto.randomUUID().slice(0, 8)
        : draft.id;
    try {
      await tool('study_save', {
        project,
        id,
        title: draft.title.trim(),
        area: draft.area,
        priority: draft.priority,
        hypothesis: draft.hypothesis,
        summary: draft.summary,
        baseline: draft.baseline || null,
        metrics: draftMetrics(draft.metrics),
        waits_on: draft.waits_on.filter((item) => item.id),
        ...(draft.version === null
          ? {
              status: draft.status,
              runs: draft.runs.map((run) => ({ run })),
              version: 0,
            }
          : { version: draft.version }),
      });
      draft = null;
      await loadList();
      if (open === id) await loadDetail(id);
      else select(id);
    } catch (reason) {
      // On create, a conflict means the ID is taken; on edit, that the study changed.
      draftError = !isConflict(reason)
        ? apiMessage(reason)
        : draft?.version === null
          ? { key: 'studies.errors.idTaken', values: { id } }
          : 'studies.errors.conflict';
    } finally {
      saving = false;
    }
  }
  let confirmDelete = $state(false);
  async function deleteStudy() {
    if (!detail) return;
    confirmDelete = false;
    try {
      await tool('study_delete', { project, id: detail.study.id });
      open = '';
      await loadList();
    } catch (reason) {
      detailError = apiMessage(reason);
    }
  }
  const runItems = $derived(runChoices(runs));
</script>

<!-- The status and area filters: in the header, or in the filter popover on phones. -->
{#snippet filterSelects(inline: boolean)}
  <Select
    size="sm"
    {inline}
    hideLabel={inline}
    labelText={$t('studies.filter.status')}
    selected={tab}
    on:change={(event) => (tab = (event.target as HTMLSelectElement).value as StudyStatus)}
    >{#each statuses as status (status)}<SelectItem
        value={status}
        text={$t('studies.tab', { status: $t(statusLabels[status]), count: counts[status] })}
      />{/each}</Select
  ><Select
    size="sm"
    {inline}
    hideLabel={inline}
    labelText={$t('studies.filter.area')}
    selected={area === null ? '' : '=' + area}
    on:change={(event) => {
      const next = (event.target as HTMLSelectElement).value;
      area = next === '' ? null : next.slice(1);
    }}
    ><SelectItem
      value=""
      text={$t('studies.filter.allAreas')}
    />{#each areas as name (name)}<SelectItem value={'=' + name} text={name} />{/each}<SelectItem
      value="="
      text={$t('studies.area.none')}
    /></Select
  >
{/snippet}

<PageRail
  target={rail}
  label={$t('studies.controls')}
  bind:search
  searchLabel={$t('studies.search')}
>
  {#if narrow}<Button
      kind="ghost"
      size="small"
      icon={Filter}
      iconDescription={$t('studies.filter.open')}
      tooltipPosition="bottom"
      aria-haspopup="dialog"
      aria-expanded={!!filtersAnchor}
      on:click={(event) =>
        (filtersAnchor = filtersAnchor ? null : (event.currentTarget as HTMLElement))}
    />{:else}{@render filterSelects(true)}{/if}
  <span class="page-rail-end"
    >{#if narrow}<Button
        size="small"
        icon={Add}
        iconDescription={$t('studies.new')}
        tooltipPosition="bottom"
        tooltipAlignment="end"
        on:click={() => startNew()}
      />{:else}<Button size="small" icon={Add} on:click={() => startNew()}
        >{$t('studies.new')}</Button
      >{/if}</span
  >
</PageRail>
{#if filtersAnchor}<ContextPopover
    anchor={filtersAnchor}
    title={$t('studies.filter.open')}
    onClose={() => (filtersAnchor = null)}
    width={300}><div class="form-stack">{@render filterSelects(false)}</div></ContextPopover
  >{/if}

{#snippet activity(study: StudySummary)}
  {#if study.activity.running}<span class="studies-activity running"
      ><span class="studies-dot" aria-hidden="true"></span>{$t('studies.activity.running', {
        count: study.activity.running,
      })}</span
    >{/if}{#if study.activity.queued}<span class="studies-activity"
      ><Time size={12} />{$t('studies.activity.queued', { count: study.activity.queued })}</span
    >{/if}{#if study.needs_verdict}<span class="studies-activity verdict"
      >{$t('studies.activity.needsVerdict')}</span
    >{/if}
{/snippet}

<!-- A compact pill that opens a menu of choices: the study's status, area and so on, an arm's verdict. -->
{#snippet pill(
  field: string,
  text: string,
  tone: string,
  choices: { value: string; text: string }[],
  current: string,
  pick: (value: string) => void,
  title: string | null = null,
  // Pills near the right edge open their menu leftwards.
  flipped: boolean = !narrow,
)}
  <OverflowMenu
    size="sm"
    portalMenu
    {flipped}
    disabled={saving}
    class="studies-pill-menu"
    aria-label={$t('studies.pill', { field, value: text })}
    title={title || $t('studies.pill', { field, value: text })}
    ><span slot="menu" class="studies-pill tone-{tone}"
      ><span class="studies-pill-text">{text}</span><ChevronDown size={12} /></span
    >{#each choices as choice (choice.value)}<OverflowMenuItem
        text={choice.text}
        iconRight={choice.value === current ? Checkmark : undefined}
        on:click={() => {
          if (choice.value !== current) pick(choice.value);
        }}
      />{/each}</OverflowMenu
  >
{/snippet}

<!-- The report's panels as a grid, or one row embedded in the notes. -->
{#snippet panelSet(layout: 'grid' | 'row', ids: string[])}<ReportPanels
    panels={reportPanels}
    {ids}
    {layout}
    defaultRuns={chartRuns}
    allRuns={runById}
    {plugins}
    {dark}
    colors={$runColors}
    {settings}
    editable
    onsave={savePanel}
    onremove={removePanel}
    removable={!usingDefaults || defaultPanels.length > 1}
    onedit={editPanel}
    refs={() => refs}
  />{/snippet}

<!-- A labelled button that shows as an icon at phone width. -->
{#snippet action(icon: typeof Edit, label: string, disabled: boolean, run: () => void)}
  {#if narrow}<Button
      kind="ghost"
      size="small"
      {icon}
      iconDescription={label}
      tooltipPosition="bottom"
      {disabled}
      on:click={run}
    />{:else}<Button kind="ghost" size="small" {icon} {disabled} on:click={run}>{label}</Button
    >{/if}
{/snippet}

<div class="studies-page" class:reading={!!open}>
  {#if error}<InlineNotification
      lowContrast
      kind="error"
      title={$t('studies.errors.loadFailed')}
      subtitle={$t(error)}
      closeButtonDescription={$t('common.notification.close')}
      on:close={() => (error = '')}
    />{/if}
  {#if studies === null}{#if !error}<p class="lineage-muted studies-status">
        {$t('common.status.loading')}
      </p>{/if}
  {:else}<div
      class="studies-layout"
      bind:this={layout}
      style:--studies-list-width={listWidth ? listWidth + 'px' : undefined}
    >
      <section class="studies-list" aria-label={$t('studies.list')}>
        <div class="studies-list-bar lineage-muted">
          <span
            >{narrow ? $t(statusLabels[tab]) + ' · ' : ''}{shown.length === inTab
              ? $t('studies.count', { count: inTab })
              : $t('studies.countFiltered', { shown: shown.length, total: inTab })}</span
          ><ListSortControl
            bind:sort
            title={$t('studies.sort.title')}
            defaultLabel={$t('studies.sort.default')}
          />
        </div>
        {#if !studies.length}<p class="studies-empty">{$t('studies.empty')}</p>
        {:else if !inTab}<p class="studies-empty">
            {$t('studies.emptyTab', { status: $t(statusLabels[tab]) })}
          </p>
        {:else if !shown.length}<p class="studies-empty">{$t('studies.noMatches')}</p>
        {:else}<div class="studies-scroll" role="listbox" aria-label={$t('studies.list')}>
            {#each shown as study (study.id)}<div
                role="option"
                class="studies-row"
                data-study={study.id}
                tabindex={study.id === (shown.some((item) => item.id === open) ? open : shown[0].id)
                  ? 0
                  : -1}
                aria-selected={study.id === open}
                onclick={() => select(study.id)}
                onkeydown={(event) => rowKey(event, study)}
              >
                <span class="studies-row-title">{study.title}</span>
                <span class="studies-row-meta">
                  {#if study.status === 'backlog'}<span
                      class="studies-priority priority-{study.priority}"
                      >{$t(priorityLabels[study.priority])}</span
                    >{#if study.ready}<span class="studies-ready"
                        ><CheckmarkFilled size={12} />{$t('studies.ready')}</span
                      >{/if}{/if}
                  {@render activity(study)}
                  {#if study.baseline_name}<span
                      class="studies-row-baseline"
                      title={study.baseline_name}
                      >{$t('studies.row.baseline', { name: study.baseline_name })}</span
                    >{/if}<span>{$t('studies.row.arms', { count: study.activity.arms })}</span>
                  {#if study.area}<span class="studies-row-area">{study.area}</span>{/if}
                  {#if sort.field !== 'default'}<span class="studies-row-time"
                      >{$t(
                        sort.field === 'updated'
                          ? 'common.listSort.updatedAt'
                          : 'common.listSort.createdAt',
                        { date: $dateMinute(study[sort.field]) },
                      )}</span
                    >{/if}
                </span>
              </div>{/each}
          </div>{/if}
        {#if !narrow}<SidebarResize
            id="studies-list"
            side="start"
            label={$t('common.sidebar.resize')}
            min={240}
            width={() =>
              layout?.querySelector('.studies-list')?.getBoundingClientRect().width ?? 360}
            max={() => (layout?.clientWidth ?? 1200) - 480}
            onresize={(next) => (listWidth = next)}
          />{/if}
      </section>

      <div class="studies-dossier">
        {#if !open}<p class="studies-empty">{$t('studies.pick')}</p>
        {:else if detailError && !detail}<InlineNotification
            lowContrast
            hideCloseButton
            kind="error"
            title={$t('studies.errors.openFailed')}
            subtitle={$t(detailError)}
          />
        {:else if !detail}<p class="lineage-muted studies-status">{$t('common.status.loading')}</p>
        {:else}{@const study = detail.study}
          <article class="studies-study" aria-labelledby="studies-title">
            <header class="studies-header">
              <div class="studies-heading">
                <Button
                  kind="ghost"
                  size="small"
                  icon={ArrowLeft}
                  class="studies-back"
                  iconDescription={$t('studies.back')}
                  tooltipPosition="right"
                  on:click={() => (open = '')}
                />
                <h2 id="studies-title" title={study.title}>{study.title}</h2>
                <div class="studies-pills">
                  {@render pill(
                    $t('studies.field.status'),
                    $t(statusLabels[study.status]),
                    statusTones[study.status],
                    statuses.map((status) => ({ value: status, text: $t(statusLabels[status]) })),
                    study.status,
                    (next) => changeStatus(next as StudyStatus),
                  )}
                  {#if study.status === 'concluded' && study.outcome}{@render pill(
                      $t('studies.conclude.outcome'),
                      $t(outcomeLabels[study.outcome]),
                      outcomeTone(study.outcome),
                      outcomes.map((outcome) => ({
                        value: outcome,
                        text: $t(outcomeLabels[outcome]),
                      })),
                      study.outcome,
                      (next) => void saveFields({ outcome: next }),
                    )}{/if}
                  {@render pill(
                    $t('studies.field.area'),
                    study.area || $t('studies.area.none'),
                    'outline',
                    [
                      { value: '', text: $t('studies.area.none') },
                      ...[
                        ...areas,
                        ...(study.area && !areas.includes(study.area) ? [study.area] : []),
                      ].map((name) => ({ value: name, text: name })),
                    ],
                    study.area,
                    (next) => void saveFields({ area: next }),
                  )}
                  {#if study.status !== 'concluded'}{@render pill(
                      $t('studies.field.priority'),
                      $t(priorityLabels[study.priority]),
                      study.priority === 'high' ? 'magenta' : 'outline',
                      priorities.map((priority) => ({
                        value: priority,
                        text: $t(priorityLabels[priority]),
                      })),
                      study.priority,
                      (next) => void saveFields({ priority: next }),
                    )}{/if}
                </div>
                <OverflowMenu
                  flipped
                  portalMenu
                  size="sm"
                  class="studies-menu"
                  iconDescription={$t('studies.menu')}
                  aria-label={$t('studies.menu')}
                  ><OverflowMenuItem
                    text={$t('studies.edit.open')}
                    on:click={editDetails}
                  /><OverflowMenuItem
                    danger
                    hasDivider
                    text={$t('studies.delete.action')}
                    on:click={() => (confirmDelete = true)}
                  /></OverflowMenu
                >
              </div>
              <div class="studies-actions">
                <Button
                  kind="tertiary"
                  size="small"
                  icon={Roadmap}
                  on:click={() => onPage('plans', { queue: study.id })}
                  >{$t('studies.action.queue')}</Button
                >{@render action(ChartLine, $t('studies.action.compare'), !comparedIds.length, () =>
                  onCompare(comparedIds),
                )}{@render action(
                  DecisionTree,
                  $t('studies.action.lineage'),
                  !comparedIds.length,
                  () => onLineage(comparedIds),
                )}{@render action(Edit, $t('studies.edit.open'), false, editDetails)}
              </div>
            </header>

            {#if conflict}<InlineNotification
                lowContrast
                hideCloseButton
                kind="warning"
                title={$t('studies.conflict.title')}
                subtitle={$t(
                  notesDraft || summaryDraft
                    ? 'studies.conflict.keepDraft'
                    : 'studies.conflict.body',
                )}
                ><svelte:fragment slot="actions"
                  ><Button kind="ghost" size="small" on:click={reload}
                    >{$t('studies.conflict.reload')}</Button
                  ></svelte:fragment
                ></InlineNotification
              >{/if}
            {#if detailError}<InlineNotification
                lowContrast
                kind="error"
                title={$t('studies.errors.saveFailed')}
                subtitle={$t(detailError)}
                closeButtonDescription={$t('common.notification.close')}
                on:close={() => (detailError = '')}
              />{/if}

            {#if concluding}<form
                class="studies-conclude form-stack"
                onsubmit={(event) => {
                  event.preventDefault();
                  void conclude();
                }}
              >
                <RadioButtonGroup
                  legendText={$t('studies.conclude.outcome')}
                  name="study-outcome"
                  selected={concluding.outcome}
                  on:change={(event) => (concluding!.outcome = event.detail as StudyOutcome)}
                  >{#each outcomes as outcome (outcome)}<RadioButton
                      value={outcome}
                      labelText={$t(outcomeLabels[outcome])}
                    />{/each}</RadioButtonGroup
                >
                <TextArea
                  labelText={$t('studies.conclude.decision')}
                  helperText={$t('studies.conclude.decisionHelp')}
                  rows={3}
                  bind:value={concluding.decision}
                />
                <div class="studies-form-actions">
                  <Button
                    kind="secondary"
                    size="small"
                    type="submit"
                    disabled={saving || !concluding.outcome}>{$t('studies.conclude.save')}</Button
                  ><Button kind="ghost" size="small" on:click={() => (concluding = null)}
                    >{$t('common.action.cancel')}</Button
                  >
                </div>
              </form>{/if}

            <!-- The hypothesis and where the study stands, with what it waits on and decided. -->
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
            <section
              class="studies-callout"
              aria-label={$t('studies.summary.region')}
              onclick={followReference}
            >
              <dl class="studies-summary">
                <div>
                  <dt>{$t('studies.field.hypothesis')}</dt>
                  <dd>{study.hypothesis || $t('studies.none')}</dd>
                </div>
                <div>
                  <dt>{$t('studies.field.summary')}</dt>
                  <dd class="studies-summary-state">
                    {#if summaryDraft}<div class="studies-summary-edit">
                        <TextArea
                          labelText={$t('studies.summary.label')}
                          hideLabel
                          rows={3}
                          bind:value={summaryDraft.text}
                        />
                        {#if summaryError}<InlineNotification
                            lowContrast
                            hideCloseButton
                            kind="error"
                            title={$t('studies.errors.saveFailed')}
                            subtitle={$t(summaryError)}
                          />{/if}
                        <div class="studies-form-actions">
                          <Button
                            size="small"
                            kind="secondary"
                            disabled={saving}
                            on:click={saveSummary}
                            >{saving
                              ? $t('common.status.saving')
                              : $t('studies.summary.save')}</Button
                          ><Button
                            kind="ghost"
                            size="small"
                            on:click={() => {
                              summaryDraft = null;
                              conflict = false;
                            }}>{$t('common.action.cancel')}</Button
                          >
                        </div>
                      </div>{:else}{#if study.summary}<!-- markdown-it escapes raw HTML (html: false), so its output is safe to insert. -->
                        <div class="studies-markdown">{@html markdown.render(study.summary)}</div>
                      {:else}<button
                          type="button"
                          class="studies-summary-empty"
                          onclick={editSummary}>{$t('studies.summary.empty')}</button
                        >{/if}<Button
                        kind="ghost"
                        size="small"
                        icon={Edit}
                        class="studies-summary-button"
                        iconDescription={$t('studies.summary.edit')}
                        tooltipPosition="left"
                        on:click={editSummary}
                      />{/if}
                  </dd>
                </div>
                {#if study.status === 'concluded'}<div>
                    <dt>{$t('studies.field.decision')}</dt>
                    <!-- markdown-it escapes raw HTML (html: false), so its output is safe to insert. -->
                    <dd class="studies-markdown">
                      {#if study.decision}{@html markdown.render(study.decision)}{:else}{$t(
                          'studies.none',
                        )}{/if}
                    </dd>
                  </div>{/if}
                {#if detail.waits_on.length}<div>
                    <dt>{$t('studies.field.waitsOn')}</dt>
                    <dd>
                      <ul class="studies-waits">
                        {#each detail.waits_on as item (item.kind + ':' + item.id)}<li
                            class:met={item.met}
                          >
                            {#if item.met}<CheckmarkFilled
                                size={16}
                                class="studies-met"
                                aria-label={$t('studies.waits.met')}
                              />{:else}<Time
                                size={16}
                                aria-label={$t('studies.waits.unmet')}
                              />{/if}
                            <span class="lineage-muted">{$t(kindLabels[item.kind])}</span>
                            <button
                              type="button"
                              class="lineage-link"
                              onclick={() => openLink(item)}>{item.label || item.id}</button
                            ><span class="lineage-muted">{item.state}</span>
                          </li>{/each}
                      </ul>
                    </dd>
                  </div>{/if}
              </dl>
            </section>

            {#if study.status === 'concluded' && !detail.claims.length}<div
                class="studies-distill-prompt"
              >
                <p>{$t('studies.distill.prompt')}</p>
                <Button kind="tertiary" size="small" icon={Add} on:click={distill}
                  >{$t('studies.distill.action')}</Button
                >
              </div>{:else}<div
                class="studies-claims"
                role="group"
                aria-labelledby="studies-claims-title"
              >
                <span id="studies-claims-title" class="studies-claims-label"
                  >{$t('studies.claims.title')}</span
                >
                {#each detail.claims as claim (claim.id)}<button
                    type="button"
                    class="studies-claim-chip"
                    class:stale={claim.validity !== 'current'}
                    title={claim.title}
                    onclick={() => onPage('knowledge', { claim: claim.id })}
                    ><span class="studies-claim-title">{claim.title}</span
                    >{#if claim.status === 'ruled_out'}<span class="studies-claim-mark ruled-out"
                        >{$t('studies.claim.ruledOut')}</span
                      >{/if}{#if claim.validity !== 'current'}<span class="studies-claim-mark"
                        >{$t(
                          claim.validity === 'superseded'
                            ? 'studies.claim.superseded'
                            : 'studies.claim.historical',
                        )}</span
                      >{/if}</button
                  >{:else}<span class="lineage-muted">{$t('studies.claims.empty')}</span>{/each}
                <Button kind="ghost" size="small" icon={Add} on:click={distill}
                  >{$t('studies.distill.action')}</Button
                >
              </div>{/if}

            <section class="studies-section" aria-labelledby="studies-arms-title">
              <div class="studies-section-head">
                <h3 id="studies-arms-title">{$t('studies.arms.title')}</h3>
                {#if compared.length}<div
                    class="studies-segmented"
                    role="group"
                    aria-label={$t('studies.arms.visibility')}
                  >
                    <button
                      type="button"
                      aria-pressed={hidden.size === 0}
                      onclick={() => setHidden(new Set())}>{$t('studies.arms.showAll')}</button
                    ><button
                      type="button"
                      aria-pressed={hidingRejected}
                      disabled={!rejected.length}
                      title={rejected.length ? undefined : $t('studies.arms.noRejected')}
                      onclick={() => setHidden(new Set(rejected))}
                      >{$t('studies.arms.hideRejected')}</button
                    >
                  </div>{/if}
                <Button
                  kind="ghost"
                  size="small"
                  icon={Settings}
                  iconDescription={$t('studies.metrics.open')}
                  tooltipPosition="bottom"
                  tooltipAlignment="end"
                  aria-haspopup="dialog"
                  aria-expanded={!!metricsAnchor}
                  on:click={openMetrics}
                />
                {@render action(Add, $t('studies.attach.open'), false, () => {
                  attach = { run: '', note: '', error: '' };
                })}
              </div>
              {#if !compared.length && !detail.plans.length}<p class="lineage-muted">
                  {$t('studies.arms.empty')}
                </p>{:else}<div class="studies-table-scroll">
                  <table class="studies-arms">
                    <thead>
                      <tr>
                        <th scope="col" class="studies-check"
                          ><span class="bx--assistive-text">{$t('studies.arms.shown')}</span></th
                        >
                        <th scope="col" class="studies-run-cell">{$t('studies.arms.run')}</th>
                        <th scope="col">{$t('studies.arms.state')}</th>
                        <th scope="col">{$t('studies.arms.change')}</th>
                        {#each metrics as metric (metric)}<th
                            scope="col"
                            class="studies-num"
                            title={metric}
                            >{#each (metricLabel.get(metric) ?? metric).split(' · ') as part, index (index)}<span
                                class="studies-metric-part">{part}</span
                              >{/each}</th
                          >{/each}
                        <th scope="col">{$t('studies.arms.verdict')}</th>
                        <th scope="col"
                          ><span class="bx--assistive-text">{$t('studies.arms.actions')}</span></th
                        >
                      </tr>
                    </thead>
                    <tbody>
                      {#each compared as arm (arm.id)}{@const set =
                          arm.parent_changes ?? arm.changes}<tr
                          class:baseline={arm.role === 'baseline'}
                          class:hidden-arm={hidden.has(arm.id)}
                          class:focused={focused?.has(arm.id)}
                          data-arm={arm.id}
                          onmouseenter={() => setHoveredRuns('study-arms', [arm.id])}
                          onmouseleave={() => setHoveredRuns('study-arms', [])}
                        >
                          <td class="studies-check"
                            ><input
                              type="checkbox"
                              checked={!hidden.has(arm.id)}
                              aria-label={$t('studies.arms.show', { name: arm.display_name })}
                              onchange={(event) => showArm(arm.id, event.currentTarget.checked)}
                            /></td
                          >
                          <td class="studies-run-cell"
                            ><div class="studies-arm-name">
                              <RunName
                                id={arm.id}
                                name={arm.display_name}
                                href={hrefOf(arm.id)}
                                onclick={(event) => openRun(event, arm.id)}
                              />{#if arm.role === 'baseline'}<Tag size="sm" type="cool-gray"
                                  >{$t('studies.arms.baseline')}</Tag
                                >{/if}
                            </div>
                            {#if arm.parent}{@const parent = arm.parent}{@const member =
                                parent.id !== null &&
                                detail.arms.some((other) => other.id === parent.id)}{@const [
                                before,
                                after,
                              ] = around($t('studies.arms.from', { name: '\u0000' }))}
                              <div class="studies-arm-sub" title={parent.display_name}>
                                {before}{#if member && parent.id}<a
                                    class="lineage-link"
                                    href={hrefOf(parent.id)}
                                    onclick={(event) => openRun(event, parent.id!)}
                                    >{parent.display_name}</a
                                  >{:else}<span>{parent.display_name}</span
                                  >{/if}{after}{#if parent.update !== null}{' '}{$t(
                                    'studies.arms.at',
                                    { update: compact(parent.update) },
                                  )}{/if}
                              </div>{/if}
                            {#if arm.result}<div class="studies-arm-result" title={arm.result}>
                                {arm.result}
                              </div>{/if}
                          </td>
                          <td>
                            <RunStateTag run={runOf(arm)} />{#if arm.progress !== null}<span
                                class="lineage-muted studies-progress"
                                >{arm.budget
                                  ? $t('studies.arms.progress', {
                                      progress: $number(arm.progress),
                                      budget: $number(arm.budget),
                                    })
                                  : $number(arm.progress)}</span
                              >{/if}
                          </td>
                          <td class="studies-changes">
                            {#if arm.role === 'baseline'}<span class="lineage-muted">–</span
                              >{:else}{#if arm.change}<span
                                  class="studies-change-text"
                                  title={arm.change}>{arm.change}</span
                                >{:else if set.count}<span
                                  class="studies-change-text lineage-muted"
                                  title={set.items.map((item) => item.key).join(', ')}
                                  >{set.items
                                    .slice(0, 3)
                                    .map((item) => shortKey(item.key))
                                    .join(', ')}</span
                                >{/if}{#if set.count || arm.changes.count}<button
                                  type="button"
                                  class="studies-keys"
                                  aria-haspopup="dialog"
                                  aria-expanded={changesOf?.id === arm.id}
                                  title={$t('studies.changes.title', { name: arm.display_name })}
                                  onclick={(event) => openChanges(event, arm)}
                                  >{$t(
                                    arm.parent_changes
                                      ? 'studies.arms.keysVsParent'
                                      : 'studies.arms.keys',
                                    { count: set.count },
                                  )}</button
                                >{:else}<span class="lineage-muted"
                                  >{$t('studies.arms.noChanges')}</span
                                >{/if}{/if}
                          </td>
                          {#each metrics as metric (metric)}{@const delta = arm.deltas[metric]}<td
                              class="studies-num"
                            >
                              <span>{value(metric, arm.values[metric])}</span>
                              {#if arm.role !== 'baseline' && delta}<span
                                  class="studies-delta {deltaClass(metric, delta.value)}"
                                  title={deltaTitle(metric, delta)}
                                  >{signed(metric, delta.value)}{#if delta.at !== null}{' '}<span
                                      class="studies-delta-at"
                                      >{$t('studies.arms.at', { update: compact(delta.at) })}</span
                                    >{/if}</span
                                >{/if}
                            </td>{/each}
                          <td
                            >{#key attempt}{@render pill(
                                $t('studies.arms.verdictOf', { name: arm.display_name }),
                                verdictLabel(arm.verdict),
                                (arm.verdict && verdictTones[arm.verdict]) || 'outline',
                                verdictChoices.map((choice) => ({
                                  value: choice.value,
                                  text: $t(choice.label),
                                })),
                                arm.verdict ?? '',
                                (next) => void setVerdict(arm, next as VerdictChoice),
                                arm.verdict_reason,
                                true,
                              )}{/key}</td
                          >
                          <td class="studies-row-menu">
                            {#if arm.via.includes('attached') && arm.role !== 'baseline'}<OverflowMenu
                                flipped
                                portalMenu
                                size="sm"
                                iconDescription={$t('studies.arms.menu', {
                                  name: arm.display_name,
                                })}
                                aria-label={$t('studies.arms.menu', { name: arm.display_name })}
                                ><OverflowMenuItem
                                  danger
                                  text={$t('studies.attach.detach')}
                                  on:click={() => void detach(arm)}
                                /></OverflowMenu
                              >{/if}
                          </td>
                        </tr>{/each}
                      {#each detail.plans as plan (plan.id)}<tr class="planned" data-plan={plan.id}>
                          <td></td>
                          <td>
                            <button
                              type="button"
                              class="lineage-link"
                              onclick={() => onPage('plans', { plan: plan.id })}>{plan.name}</button
                            >
                          </td>
                          <td>
                            <Tag size="sm" type="outline"
                              >{plan.status === 'started'
                                ? $t('studies.plan.started')
                                : plan.queue === null
                                  ? $t('studies.plan.waiting')
                                  : $t('studies.plan.queued', { position: plan.queue })}</Tag
                            >
                          </td>
                          <td class="studies-changes"
                            >{#if plan.change}<span class="studies-change-text" title={plan.change}
                                >{plan.change}</span
                              >{/if}</td
                          >
                          {#each metrics as metric (metric)}<td class="studies-num lineage-muted"
                              >–</td
                            >{/each}
                          <td></td>
                          <td></td>
                        </tr>{/each}
                    </tbody>
                  </table>
                </div>{/if}
            </section>

            <!-- The report's panels not embedded in the notes. -->
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
            <section
              class="studies-section studies-panels"
              aria-labelledby="studies-panels-title"
              onclick={followReference}
            >
              <div class="studies-section-head">
                <h3 id="studies-panels-title">{$t('studies.panels.title')}</h3>
                {@render action(Add, $t('studies.panels.add'), false, () => editPanel(null))}
              </div>
              {#if usingDefaults && !lineChart}<p class="lineage-muted">
                  {$t('studies.chart.unavailable')}
                </p>{:else if !reportPanels.length}<p class="lineage-muted">
                  {$t('studies.panels.empty')}
                </p>{:else}{@render panelSet('grid', gridIds)}{/if}
            </section>

            {#if evidence.length}<section class="studies-section studies-evidence">
                <Accordion size="sm">
                  <AccordionItem title={$t('studies.evidence.title', { count: evidence.length })}>
                    <ul class="studies-evidence-list">
                      {#each evidence as arm (arm.id)}<li data-arm={arm.id}>
                          <RunName
                            id={arm.id}
                            name={arm.display_name}
                            href={hrefOf(arm.id)}
                            onclick={(event) => openRun(event, arm.id)}
                          />
                          <span class="lineage-muted">{arm.job_type}</span>
                          <RunStateTag run={runOf(arm)} />
                          {#if arm.note}<span class="studies-evidence-note">{arm.note}</span>{/if}
                          <OverflowMenu
                            flipped
                            size="sm"
                            iconDescription={$t('studies.arms.menu', { name: arm.display_name })}
                            aria-label={$t('studies.arms.menu', { name: arm.display_name })}
                            ><OverflowMenuItem
                              danger
                              text={$t('studies.attach.detach')}
                              on:click={() => void detach(arm)}
                            /></OverflowMenu
                          >
                        </li>{/each}
                    </ul>
                  </AccordionItem>
                </Accordion>
              </section>{/if}

            <section class="studies-section studies-notes" aria-labelledby="studies-notes-title">
              <div class="studies-section-head">
                <h3 id="studies-notes-title">{$t('studies.notes.title')}</h3>
                {#if !notesDraft}<Button kind="ghost" size="small" icon={Edit} on:click={editNotes}
                    >{$t('studies.notes.edit')}</Button
                  >{/if}
              </div>
              {#if notesDraft}<TextArea
                  labelText={$t('studies.notes.label')}
                  hideLabel
                  rows={12}
                  bind:value={notesDraft.text}
                />
                {#if notesError}<InlineNotification
                    lowContrast
                    hideCloseButton
                    kind="error"
                    title={$t('studies.errors.saveFailed')}
                    subtitle={$t(notesError)}
                  />{/if}
                <div class="studies-form-actions">
                  <Button size="small" kind="secondary" disabled={saving} on:click={saveNotes}
                    >{saving ? $t('common.status.saving') : $t('studies.notes.save')}</Button
                  ><Button
                    kind="ghost"
                    size="small"
                    on:click={() => {
                      notesDraft = null;
                      conflict = false;
                    }}>{$t('common.action.cancel')}</Button
                  >
                </div>
              {:else if study.notes}<!-- markdown-it escapes raw HTML (html: false), so its output is safe to insert. Links to
                     runs, claims and studies open in place; each link is its own keyboard target. -->
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div class="studies-markdown" onclick={followReference}>
                  {#each notesChunks as chunk, index (index)}{#if chunk.kind === 'markdown'}{@html markdown.render(
                        chunk.text,
                        notesEnv,
                      )}{:else}{@render panelSet('row', chunk.ids)}{/if}{/each}
                </div>
              {:else}<p class="lineage-muted">{$t('studies.notes.empty')}</p>{/if}
            </section>

            <footer class="lineage-muted studies-version">
              {$t('studies.meta', {
                version: study.version,
                date: $date(study.updated),
              })}{study.by ? ' · ' + study.by : ''}
            </footer>
          </article>
        {/if}
      </div>
    </div>{/if}
</div>

{#if metricsAnchor && detail}<ContextPopover
    anchor={metricsAnchor}
    title={$t('studies.metrics.open')}
    onClose={() => (metricsAnchor = null)}
    width={400}
    ><div class="form-stack">
      <p class="lineage-muted">
        {detail.study.metrics.length
          ? $t('studies.metrics.pinned', { count: detail.study.metrics.length })
          : $t('studies.metrics.default')}
      </p>
      {#key attempt}<ul class="studies-metric-options">
          {#each metrics as metric (metric)}{@const option = optionOf(metric)}
            <li>
              <div class="studies-metric-name">
                <span title={metric}>{metric}</span>
                <Button
                  kind="ghost"
                  size="small"
                  icon={Close}
                  iconDescription={$t('studies.metrics.unpin', { metric })}
                  tooltipPosition="left"
                  disabled={saving || metrics.length <= 1}
                  on:click={() => pinMetric(metric, false)}
                />
              </div>
              <div class="studies-metric-format">
                <Select
                  size="sm"
                  labelText={$t('studies.metrics.format')}
                  disabled={saving}
                  selected={formatOf(option)}
                  on:change={(event) =>
                    setFormat(metric, (event.target as HTMLSelectElement).value as FormatChoice)}
                  ><SelectItem
                    value="number"
                    text={$t('studies.metrics.formatNumber')}
                  /><SelectItem
                    value="percent"
                    text={$t('studies.metrics.formatPercent')}
                  /><SelectItem value="scale" text={$t('studies.metrics.formatScale')} /></Select
                >
                {#if formatOf(option) === 'scale'}<TextInput
                    size="sm"
                    type="number"
                    labelText={$t('studies.metrics.scale')}
                    disabled={saving}
                    value={String(option?.scale ?? '')}
                    on:change={(event) => {
                      const scale = Number(event.detail);
                      if (Number.isFinite(scale) && scale > 0 && scale !== option?.scale)
                        setMetricOption(metric, { scale });
                    }}
                  />{/if}
                <Select
                  size="sm"
                  labelText={$t('studies.metrics.goal')}
                  disabled={saving}
                  selected={option?.goal ?? ''}
                  on:change={(event) =>
                    setMetricOption(metric, {
                      goal: ((event.target as HTMLSelectElement).value || undefined) as
                        MetricOption['goal'] | undefined,
                    })}
                  ><SelectItem value="" text={$t('studies.metrics.goalNone')} /><SelectItem
                    value="max"
                    text={$t('studies.metrics.goalMax')}
                  /><SelectItem value="min" text={$t('studies.metrics.goalMin')} /></Select
                >
              </div>
            </li>{/each}
        </ul>{/key}
      <Choice
        labelText={$t('studies.metrics.add')}
        placeholder={$t('studies.metrics.addPlaceholder')}
        disabled={saving || metrics.length >= 4}
        selectionClearedText={$t('common.combobox.selectionCleared')}
        filterResultsText={(count) => resultCount(count, $t)}
        translateWithId={(id) =>
          $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
        translateWithIdSelection={() => $t('common.combobox.clear')}
        shouldFilterItem={filterChoice}
        items={metricNames
          .filter((name) => !metrics.includes(name))
          .map((name) => ({ id: name, text: name }))}
        on:select={(event) => {
          if (event.detail.selectedId) pinMetric(String(event.detail.selectedId), true);
        }}
      />
    </div></ContextPopover
  >{/if}

{#if changesOf && changesArm}{@const vs = changesArm.parent_changes
    ? changesOf.vs
    : 'baseline'}{@const set = changeSet(changesArm, vs)}<ContextPopover
    anchor={changesOf.anchor}
    title={$t('studies.changes.title', { name: changesArm.display_name })}
    onClose={() => (changesOf = null)}
    width={460}
    ><div class="form-stack">
      {#if changesArm.parent_changes && changesArm.parent}<ContentSwitcher
          size="sm"
          selectedIndex={vs === 'parent' ? 0 : 1}
          on:change={(event) => {
            if (changesOf) changesOf.vs = event.detail === 0 ? 'parent' : 'baseline';
          }}
          ><Switch
            text={$t('studies.changes.vsParent', { name: changesArm.parent.display_name })}
          /><Switch
            text={$t('studies.changes.vsBaseline', { name: baseline?.display_name ?? '' })}
          /></ContentSwitcher
        >{:else}<p class="lineage-muted">
          {$t('studies.changes.vsBaseline', { name: baseline?.display_name ?? '' })}
        </p>{/if}
      {#if set.items.length}<ul class="studies-change-list">
          {#each set.items as item (item.key)}<li>
              <code class="studies-change-key" title={item.key}>{item.key}</code>
              <span class="studies-change-values"
                ><span title={configValue(item.from)}>{configValue(item.from)}</span><span
                  aria-hidden="true">→</span
                ><span title={configValue(item.to)}>{configValue(item.to)}</span></span
              >
            </li>{/each}
        </ul>{:else}<p class="lineage-muted">{$t('studies.arms.noChanges')}</p>{/if}
      {#if set.count > set.items.length}<p class="lineage-muted">
          {$t('studies.changes.more', { count: set.count - set.items.length })}
        </p>{/if}
    </div></ContextPopover
  >{/if}

{#if detail}<ReportPanelEditor
    bind:open={panelEditorOpen}
    panel={editingPanel}
    taken={reportPanels.map((panel) => panel.id)}
    candidates={candidateRuns}
    defaultRuns={chartRuns}
    allRuns={runById}
    {plugins}
    {dark}
    colors={$runColors}
    {settings}
    onsave={async (panel) => {
      await savePanel(panel);
      panelEditorOpen = false;
    }}
  />{/if}

{#if attach}<Modal
    open
    size="sm"
    hasForm
    modalHeading={$t('studies.attach.title')}
    primaryButtonText={$t('studies.attach.save')}
    primaryButtonDisabled={saving || !attach.run}
    secondaryButtonText={$t('common.action.cancel')}
    iconDescription={$t('common.action.close')}
    on:click:button--secondary={() => (attach = null)}
    on:close={() => (attach = null)}
    on:submit={attachRun}
  >
    <div class="form-stack">
      {#if attach.error}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('studies.errors.saveFailed')}
          subtitle={$t(attach.error)}
        />{/if}
      <Choice
        labelText={$t('studies.attach.run')}
        helperText={$t('studies.attach.help')}
        placeholder={$t('studies.attach.placeholder')}
        selectionClearedText={$t('common.combobox.selectionCleared')}
        filterResultsText={(count) => resultCount(count, $t)}
        translateWithId={(id) =>
          $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
        translateWithIdSelection={() => $t('common.combobox.clear')}
        shouldFilterItem={filterChoice}
        items={attachItems}
        selectedId={attach.run || undefined}
        on:select={(event) => (attach!.run = String(event.detail.selectedId ?? ''))}
        on:clear={() => (attach!.run = '')}
      />
      <TextInput labelText={$t('studies.attach.note')} bind:value={attach.note} />
    </div>
  </Modal>{/if}

{#if confirmDelete && detail}<Modal
    open
    danger
    size="xs"
    modalHeading={$t('studies.delete.title', { title: detail.study.title })}
    primaryButtonText={$t('studies.delete.action')}
    secondaryButtonText={$t('common.action.cancel')}
    iconDescription={$t('common.action.close')}
    on:click:button--secondary={() => (confirmDelete = false)}
    on:close={() => (confirmDelete = false)}
    on:submit={deleteStudy}
  >
    <p>{$t('studies.delete.body')}</p>
  </Modal>{/if}

{#if draft}<Modal
    open
    hasScrollingContent
    iconDescription={$t('common.action.close')}
    modalHeading={draft.version === null ? $t('studies.new') : $t('studies.edit.title')}
    primaryButtonText={saving
      ? $t('common.status.saving')
      : draft.version === null
        ? $t('studies.edit.create')
        : $t('studies.edit.save')}
    primaryButtonDisabled={saving || !validDraft}
    secondaryButtonText={$t('common.action.cancel')}
    on:click:button--secondary={() => (draft = null)}
    on:close={() => (draft = null)}
    on:submit={saveDraft}
  >
    <div class="form-stack">
      {#if draftError}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('studies.errors.saveFailed')}
          subtitle={$t(draftError)}
        />{/if}
      <TextInput
        labelText={$t('studies.edit.titleLabel')}
        bind:value={draft.title}
        on:input={() => {
          if (draft && !draft.idEdited) draft.id = slug(draft.title);
        }}
      />
      <TextInput
        labelText={$t('studies.edit.id')}
        helperText={draft.version === null ? $t('studies.edit.idHelp') : undefined}
        disabled={draft.version !== null}
        bind:value={draft.id}
        on:input={() => (draft!.idEdited = true)}
      />
      <div class="studies-form-row">
        <Select
          labelText={$t('studies.field.area')}
          selected={'=' + draft.area}
          on:change={(event) => (draft!.area = (event.target as HTMLSelectElement).value.slice(1))}
          ><SelectItem
            value="="
            text={$t('studies.area.none')}
          />{#each areas as name (name)}<SelectItem value={'=' + name} text={name} />{/each}</Select
        >
        {#if draft.version === null}<Select
            labelText={$t('studies.field.status')}
            selected={draft.status}
            on:change={(event) =>
              (draft!.status = (event.target as HTMLSelectElement).value as StudyStatus)}
            >{#each statuses.filter((status) => status !== 'concluded') as status (status)}<SelectItem
                value={status}
                text={$t(statusLabels[status])}
              />{/each}</Select
          >{/if}
        <Select
          labelText={$t('studies.field.priority')}
          selected={draft.priority}
          on:change={(event) =>
            (draft!.priority = (event.target as HTMLSelectElement).value as StudyPriority)}
          >{#each priorities as priority (priority)}<SelectItem
              value={priority}
              text={$t(priorityLabels[priority])}
            />{/each}</Select
        >
      </div>
      <TextArea labelText={$t('studies.field.hypothesis')} rows={3} bind:value={draft.hypothesis} />
      <TextArea
        labelText={$t('studies.field.summary')}
        helperText={$t('studies.summary.help')}
        rows={3}
        bind:value={draft.summary}
      />
      <Choice
        labelText={$t('studies.edit.baseline')}
        placeholder={$t('studies.edit.baselinePlaceholder')}
        selectionClearedText={$t('common.combobox.selectionCleared')}
        filterResultsText={(count) => resultCount(count, $t)}
        translateWithId={(id) =>
          $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
        translateWithIdSelection={() => $t('common.combobox.clear')}
        shouldFilterItem={filterChoice}
        items={runItems}
        selectedId={draft.baseline || undefined}
        on:select={(event) => (draft!.baseline = String(event.detail.selectedId ?? ''))}
        on:clear={() => (draft!.baseline = '')}
      />
      <TextInput
        labelText={$t('studies.edit.metrics')}
        helperText={$t('studies.edit.metricsHelp')}
        invalid={draftMetrics(draft.metrics).length > 4}
        invalidText={$t('studies.edit.metricsLimit')}
        bind:value={draft.metrics}
      />
      {#if draft.runs.length}<fieldset class="studies-form-runs">
          <legend class="bx--label">{$t('studies.edit.attached')}</legend>
          <ul>
            {#each draft.runs as id (id)}<li>
                <RunName {id} name={runById.get(id)?.display_name ?? shortId(id)} />
                <Button
                  kind="ghost"
                  size="small"
                  icon={TrashCan}
                  iconDescription={$t('studies.edit.removeRun')}
                  on:click={() => (draft!.runs = draft!.runs.filter((run) => run !== id))}
                />
              </li>{/each}
          </ul>
        </fieldset>{/if}
      {#if draft.version !== null}<fieldset class="studies-form-waits">
          <legend class="bx--label">{$t('studies.field.waitsOn')}</legend>
          {#each draft.waits_on as item, position (position)}<div class="studies-form-row">
              <Select
                labelText={$t('studies.waits.kindLabel')}
                selected={item.kind}
                on:change={(event) => {
                  item.kind = (event.target as HTMLSelectElement).value as StudyLink['kind'];
                  item.id = '';
                }}
                >{#each linkKinds as kind (kind)}<SelectItem
                    value={kind}
                    text={$t(kindLabels[kind])}
                  />{/each}</Select
              >
              {#key item.kind}<Choice
                  labelText={$t('studies.waits.item')}
                  selectionClearedText={$t('common.combobox.selectionCleared')}
                  filterResultsText={(count) => resultCount(count, $t)}
                  translateWithId={(id) =>
                    $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
                  translateWithIdSelection={() => $t('common.combobox.clear')}
                  shouldFilterItem={filterChoice}
                  items={linkItems(item.kind)}
                  selectedId={item.id || undefined}
                  on:select={(event) => (item.id = String(event.detail.selectedId ?? ''))}
                />{/key}
              <Button
                kind="ghost"
                size="field"
                icon={TrashCan}
                iconDescription={$t('studies.waits.remove')}
                on:click={() => draft!.waits_on.splice(position, 1)}
              />
            </div>{/each}
          <Button
            kind="ghost"
            size="small"
            icon={Add}
            on:click={() => draft!.waits_on.push({ kind: 'run', id: '' })}
            >{$t('studies.waits.add')}</Button
          >
        </fieldset>{/if}
    </div>
  </Modal>{/if}

<style>
  :global(.layered-shell > main.studies-main) {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .studies-page {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
  }
  .studies-page > :global(.bx--inline-notification) {
    margin: 8px 16px 0;
  }
  .studies-status,
  .studies-empty {
    padding: 16px;
    color: var(--cds-text-02);
  }
  .studies-layout {
    position: relative;
    display: grid;
    flex: 1 1 auto;
    grid-template-columns:
      min(max(240px, var(--studies-list-width, 360px)), calc(100% - 480px))
      minmax(0, 1fr);
    min-height: 0;
  }
  .studies-list {
    position: relative;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border-right: 1px solid var(--cds-ui-03);
  }
  .studies-list-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 0 8px 0 16px;
    border-bottom: 1px solid var(--cds-ui-03);
  }
  .studies-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
  }
  .studies-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 10px 16px;
    border-bottom: 1px solid var(--cds-ui-03);
    cursor: pointer;
    outline: none;
  }
  .studies-row:hover {
    background: var(--cds-hover-ui);
  }
  .studies-row[aria-selected='true'] {
    background: var(--cds-selected-ui);
    box-shadow: inset 3px 0 0 var(--cds-interactive-04);
  }
  .studies-row:focus-visible {
    box-shadow: inset 0 0 0 2px var(--cds-focus);
  }
  .studies-row-title {
    overflow: hidden;
    font-size: 14px;
    line-height: 20px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px 10px;
    min-width: 0;
    font-size: 12px;
    line-height: 16px;
    color: var(--cds-text-02);
  }
  .studies-row-baseline {
    max-width: 12rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-row-area {
    margin-left: auto;
  }
  .studies-activity {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--cds-text-01);
  }
  .studies-activity :global(svg) {
    fill: currentColor;
  }
  .studies-activity.verdict {
    font-weight: 600;
    color: var(--cds-text-error, var(--cds-support-01));
  }
  .studies-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--cds-support-04);
  }
  .studies-priority.priority-high {
    font-weight: 600;
    color: var(--cds-text-01);
  }
  .studies-ready {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--cds-support-02);
  }
  .studies-ready :global(svg) {
    fill: currentColor;
  }
  .studies-dossier {
    min-width: 0;
    min-height: 0;
    overflow: auto;
    background: var(--cds-ui-01);
    container-type: inline-size;
  }
  .studies-study {
    --page-gutter: 24px;
    padding: 0 24px 24px;
  }
  .studies-header {
    position: sticky;
    top: 0;
    z-index: 2;
    margin: 0 -24px;
    padding: 8px 16px 6px 24px;
    border-bottom: 1px solid var(--cds-ui-03);
    background: var(--cds-ui-01);
  }
  /* Row one: back, title, pills, menu; the pills wrap under the title in a narrow dossier. */
  .studies-heading {
    display: grid;
    grid-template-areas: 'back title pills menu';
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 4px 8px;
  }
  .studies-heading :global(.studies-back) {
    display: none;
    grid-area: back;
  }
  .studies-heading h2 {
    display: -webkit-box;
    grid-area: title;
    overflow: hidden;
    font-size: 18px;
    font-weight: 400;
    line-height: 24px;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .studies-pills {
    display: flex;
    grid-area: pills;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    min-width: 0;
  }
  .studies-heading :global(.studies-menu) {
    grid-area: menu;
  }
  @container (max-width: 640px) {
    .studies-heading {
      grid-template-areas: 'back title menu' 'pills pills pills';
      grid-template-columns: auto minmax(0, 1fr) auto;
    }
    .studies-pills {
      justify-content: flex-start;
    }
  }
  .studies-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-top: 6px;
  }
  /* Pills: a Carbon tag look on an overflow-menu trigger. */
  :global(.bx--overflow-menu.studies-pill-menu) {
    width: auto;
    min-width: 0;
    height: auto;
    min-height: 0;
    padding: 0;
    background: none;
  }
  :global(.bx--overflow-menu.studies-pill-menu:hover),
  :global(.bx--overflow-menu.studies-pill-menu.bx--overflow-menu--open) {
    background: none;
    box-shadow: none;
  }
  :global(.bx--overflow-menu.studies-pill-menu.bx--overflow-menu--open .studies-pill) {
    box-shadow: inset 0 0 0 1px var(--cds-focus);
  }
  .studies-pill {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    max-width: 14rem;
    height: 22px;
    padding: 0 6px 0 8px;
    border-radius: 11px;
    font-size: 12px;
    line-height: 16px;
    white-space: nowrap;
    color: var(--cds-text-01);
    background: var(--cds-ui-03);
  }
  .studies-pill-text {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .studies-pill :global(svg) {
    flex: none;
    fill: currentColor;
  }
  .studies-pill:hover {
    filter: brightness(0.95);
  }
  .studies-pill.tone-outline {
    color: var(--cds-text-02);
    background: transparent;
    box-shadow: inset 0 0 0 1px var(--cds-ui-04);
  }
  .studies-pill.tone-blue {
    color: var(--cds-tag-color-blue);
    background: var(--cds-tag-background-blue);
  }
  .studies-pill.tone-green {
    color: var(--cds-tag-color-green);
    background: var(--cds-tag-background-green);
  }
  .studies-pill.tone-red {
    color: var(--cds-tag-color-red);
    background: var(--cds-tag-background-red);
  }
  .studies-pill.tone-magenta {
    color: var(--cds-tag-color-magenta);
    background: var(--cds-tag-background-magenta);
  }
  .studies-pill.tone-gray {
    color: var(--cds-tag-color-gray);
    background: var(--cds-tag-background-gray);
  }
  .studies-pill.tone-cool-gray {
    color: var(--cds-tag-color-cool-gray);
    background: var(--cds-tag-background-cool-gray);
  }
  .studies-pill.tone-warm-gray {
    color: var(--cds-tag-color-warm-gray);
    background: var(--cds-tag-background-warm-gray);
  }
  .studies-study > :global(.bx--inline-notification) {
    max-width: none;
    margin-top: 12px;
  }
  .studies-conclude,
  .studies-distill-prompt {
    margin-top: 16px;
    padding: 16px;
    border: 1px solid var(--cds-ui-03);
    border-left: 3px solid var(--cds-interactive-04);
    background: var(--cds-ui-background);
  }
  .studies-distill-prompt {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 16px;
  }
  .studies-form-actions {
    display: flex;
    gap: 8px;
    margin-top: 8px;
  }
  .studies-callout {
    margin-top: 16px;
    padding: 12px 16px;
    border-left: 3px solid var(--cds-interactive-04);
    background: var(--cds-ui-background);
  }
  .studies-summary {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 8px 16px;
    font-size: 14px;
    line-height: 20px;
  }
  .studies-summary > div {
    display: contents;
  }
  .studies-summary dt {
    color: var(--cds-text-02);
  }
  .studies-summary dd {
    min-width: 0;
    overflow-wrap: anywhere;
    white-space: pre-line;
  }
  .studies-summary dd.studies-markdown,
  .studies-summary dd.studies-summary-state {
    white-space: normal;
  }
  .studies-summary-state {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  .studies-summary-state > .studies-markdown,
  .studies-summary-edit {
    flex: 1 1 auto;
    min-width: 0;
  }
  .studies-summary-state > .studies-markdown :global(:last-child) {
    margin-bottom: 0;
  }
  .studies-summary .studies-markdown :global(p) {
    font-size: inherit;
    line-height: inherit;
  }
  .studies-summary-state :global(.studies-summary-button) {
    flex: none;
    margin: -6px -8px -6px auto;
  }
  .studies-summary-empty {
    padding: 0;
    border: 0;
    font: inherit;
    text-align: left;
    color: var(--cds-text-02);
    background: none;
    cursor: pointer;
  }
  .studies-summary-empty:hover {
    color: var(--cds-link-01);
    text-decoration: underline;
  }
  @container (max-width: 520px) {
    .studies-summary {
      grid-template-columns: minmax(0, 1fr);
      gap: 2px;
    }
    .studies-summary > div + div dt {
      margin-top: 6px;
    }
  }
  .studies-markdown {
    font-size: 14px;
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .studies-markdown :global(:is(p, ul, ol, pre, blockquote, table)) {
    margin-bottom: 8px;
  }
  .studies-markdown :global(:is(ul, ol)) {
    padding-left: 20px;
  }
  .studies-markdown :global(ul) {
    list-style: disc;
  }
  .studies-markdown :global(ol) {
    list-style: decimal;
  }
  .studies-markdown :global(code) {
    font-family: 'IBM Plex Mono', monospace;
    font-size: 13px;
  }
  .studies-markdown :global(table) {
    display: block;
    overflow-x: auto;
    max-width: 100%;
    border-collapse: collapse;
    font-variant-numeric: tabular-nums;
  }
  .studies-markdown :global(:is(th, td)) {
    padding: 4px 12px;
    border: 1px solid var(--cds-ui-03);
    text-align: left;
    white-space: nowrap;
  }
  .studies-markdown :global(th) {
    font-weight: 600;
    background: var(--cds-ui-01);
  }
  .studies-markdown :global(h1),
  .studies-markdown :global(h2),
  .studies-markdown :global(h3),
  .studies-markdown :global(h4) {
    margin: 12px 0 4px;
    font-size: 14px;
    font-weight: 600;
  }
  .studies-waits {
    display: flex;
    flex-wrap: wrap;
    gap: 2px 16px;
  }
  .studies-waits li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 8px;
  }
  .studies-waits li :global(svg) {
    flex: none;
    fill: var(--cds-text-02);
  }
  .studies-waits li.met :global(svg) {
    fill: var(--cds-support-02);
  }
  .studies-section {
    margin-top: 24px;
  }
  .studies-section-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .studies-section-head h3 {
    margin-right: auto;
    font-size: 16px;
    font-weight: 600;
    line-height: 22px;
  }
  /*
   * A table wider than the dossier scrolls sideways under its pinned checkbox and run columns.
   */
  .studies-table-scroll {
    max-width: 100%;
    overflow-x: auto;
    /* The pinned cells stack among themselves, below the sticky page header. */
    isolation: isolate;
  }
  .studies-arms .studies-check,
  .studies-arms .studies-run-cell {
    position: sticky;
    z-index: 1;
    background: var(--cds-ui-01);
  }
  .studies-arms .studies-check {
    left: 0;
    box-sizing: border-box;
    min-width: 28px;
    max-width: 28px;
  }
  .studies-arms .studies-run-cell {
    left: 28px;
  }
  /* A focused run link shows its full name below the cell, over the next row's pinned cell. */
  .studies-arms td.studies-run-cell:focus-within {
    z-index: 2;
  }
  /* A pinned cell fades its content, not its background, so scrolled columns stay hidden. */
  .studies-arms tr.hidden-arm td.studies-run-cell > * {
    opacity: 0.5;
  }
  .studies-arms {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
  }
  .studies-arms th {
    padding: 6px 12px 6px 0;
    border-bottom: 1px solid var(--cds-ui-04);
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
    color: var(--cds-text-02);
  }
  .studies-arms td {
    padding: 4px 12px 4px 0;
    border-bottom: 1px solid var(--cds-ui-03);
    vertical-align: middle;
  }
  .studies-arms tr.baseline td {
    background: var(--cds-ui-background);
  }
  .studies-arms tbody tr:hover td,
  .studies-arms tbody tr.focused td {
    background: var(--cds-hover-ui);
  }
  .studies-arms tr.focused td:first-child {
    box-shadow: inset 3px 0 0 var(--cds-interactive-04);
  }
  .studies-arms tr.hidden-arm td:not(.studies-check, .studies-run-cell) {
    opacity: 0.5;
  }
  .studies-arms .studies-check {
    width: 28px;
    padding-right: 4px;
  }
  .studies-check input {
    width: 16px;
    height: 16px;
    margin: 0;
    vertical-align: middle;
    accent-color: var(--cds-interactive-04);
    cursor: pointer;
  }
  .studies-arms tr.planned td {
    color: var(--cds-text-02);
  }
  .studies-arms th.studies-num,
  .studies-arms td.studies-num {
    max-width: 11rem;
    overflow: hidden;
    text-align: right;
    text-overflow: ellipsis;
  }
  .studies-arm-name {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 10rem;
    max-width: 18rem;
  }
  .studies-arm-sub,
  .studies-arm-result {
    max-width: 18rem;
    overflow: hidden;
    font-size: 12px;
    line-height: 16px;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--cds-text-02);
  }
  .studies-arm-result {
    font-style: italic;
  }
  .studies-arm-name :global(.bx--tag) {
    flex: none;
    margin: 0;
  }
  /* In a narrow dossier the run column leaves room to see the state beside it. */
  @container (max-width: 600px) {
    .studies-arm-name,
    .studies-arm-sub,
    .studies-arm-result {
      min-width: 0;
      max-width: 11rem;
    }
  }
  .studies-progress {
    display: block;
  }
  .studies-changes {
    min-width: 13rem;
    max-width: 22rem;
  }
  .studies-arms th.studies-num {
    min-width: 6rem;
    white-space: normal;
    vertical-align: bottom;
  }
  .studies-metric-part {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-metric-part + .studies-metric-part {
    font-weight: 400;
  }
  .studies-change-text {
    display: -webkit-box;
    overflow: hidden;
    line-height: 18px;
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
  }
  .studies-keys {
    margin-top: 2px;
    padding: 0 6px;
    border: 1px solid var(--cds-ui-04);
    border-radius: 8px;
    font: inherit;
    font-size: 11px;
    line-height: 16px;
    white-space: nowrap;
    color: var(--cds-text-02);
    background: none;
    cursor: pointer;
  }
  .studies-keys:hover,
  .studies-keys[aria-expanded='true'] {
    color: var(--cds-text-01);
    border-color: var(--cds-interactive-04);
  }
  .studies-keys:focus-visible {
    outline: 2px solid var(--cds-focus);
  }
  .studies-delta {
    display: block;
    font-size: 12px;
    white-space: nowrap;
    color: var(--cds-text-02);
  }
  .studies-delta.better {
    color: var(--cds-support-02);
  }
  .studies-delta.worse {
    color: var(--cds-text-error, var(--cds-support-01));
  }
  .studies-delta-at {
    font-size: 11px;
    color: var(--cds-text-02);
  }
  .studies-segmented {
    display: inline-flex;
    border: 1px solid var(--cds-ui-04);
    border-radius: 2px;
  }
  .studies-segmented button {
    padding: 0 8px;
    border: 0;
    font: inherit;
    font-size: 12px;
    line-height: 22px;
    color: var(--cds-text-02);
    background: none;
    cursor: pointer;
  }
  .studies-segmented button + button {
    border-left: 1px solid var(--cds-ui-04);
  }
  .studies-segmented button[aria-pressed='true'] {
    color: var(--cds-text-01);
    background: var(--cds-selected-ui);
  }
  .studies-segmented button:disabled {
    color: var(--cds-disabled-02);
    cursor: default;
  }
  .studies-segmented button:focus-visible {
    outline: 2px solid var(--cds-focus);
    outline-offset: -2px;
  }
  .studies-change-list {
    max-height: min(60vh, 28rem);
    overflow: auto;
    font-size: 12px;
    line-height: 16px;
  }
  .studies-change-list li {
    padding: 4px 0;
    border-bottom: 1px solid var(--cds-ui-03);
  }
  .studies-change-key {
    display: block;
    overflow: hidden;
    font-family: 'IBM Plex Mono', monospace;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-change-values {
    display: flex;
    gap: 6px;
    padding-left: 12px;
    color: var(--cds-text-02);
  }
  .studies-change-values > span:not([aria-hidden]) {
    min-width: 0;
    max-width: 45%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-change-values > span:last-child {
    color: var(--cds-text-01);
  }
  .studies-row-menu {
    width: 32px;
  }
  .studies-metric-options li {
    padding: 6px 0;
    border-bottom: 1px solid var(--cds-ui-03);
  }
  .studies-metric-name {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
  }
  .studies-metric-name > span {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    font-family: 'IBM Plex Mono', monospace;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-metric-format {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
  }
  .studies-metric-format > :global(*) {
    flex: 1 1 6rem;
    min-width: 0;
  }
  .studies-evidence :global(.bx--accordion__content) {
    padding-right: 0;
  }
  .studies-evidence-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    padding: 4px 0;
  }
  .studies-evidence-note {
    flex: 1 1 12rem;
    min-width: 0;
    font-size: 12px;
    color: var(--cds-text-02);
  }
  .studies-claims {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    margin-top: 8px;
    font-size: 12px;
  }
  .studies-claims-label {
    margin-right: 4px;
    color: var(--cds-text-02);
  }
  .studies-claim-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: min(24rem, 100%);
    height: 24px;
    padding: 0 10px;
    border: 1px solid var(--cds-ui-04);
    border-radius: 12px;
    font: inherit;
    color: var(--cds-link-01);
    background: var(--cds-ui-01);
    cursor: pointer;
  }
  .studies-claim-chip:hover {
    background: var(--cds-hover-ui);
  }
  .studies-claim-chip:focus-visible {
    outline: 2px solid var(--cds-focus);
    outline-offset: -2px;
  }
  .studies-claim-chip.stale {
    color: var(--cds-text-02);
  }
  .studies-claim-title {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .studies-claim-mark {
    flex: none;
    color: var(--cds-text-02);
  }
  .studies-claim-mark.ruled-out {
    color: var(--cds-text-error, var(--cds-support-01));
  }
  .studies-version {
    margin-top: 24px;
    padding-top: 12px;
    border-top: 1px solid var(--cds-ui-03);
    font-size: 12px;
  }
  .studies-form-row {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 8px 16px;
  }
  .studies-form-row > :global(*) {
    flex: 1 1 10rem;
  }
  .studies-form-runs ul {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .studies-form-runs li {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  @media (max-width: 1055px) {
    /* The dossier takes the page while a study is open; Back returns to the list. */
    .studies-layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .studies-page.reading .studies-list,
    .studies-page:not(.reading) .studies-dossier {
      display: none;
    }
    .studies-list {
      border-right: 0;
    }
    .studies-list :global(.sidebar-resize) {
      display: none;
    }
    .studies-heading :global(.studies-back) {
      display: inline-flex;
    }
    .studies-heading {
      column-gap: 4px;
    }
    .studies-study {
      --page-gutter: 16px;
      padding: 0 16px 24px;
    }
    .studies-callout {
      margin-inline: -16px;
    }
    .studies-header {
      margin: 0 -16px;
      padding: 6px 8px;
    }
  }
</style>
