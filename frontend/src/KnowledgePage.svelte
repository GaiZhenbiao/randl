<script lang="ts">
  // A project's Knowledge (docs/guides/ledger.md): its claims, each established or ruled out,
  // grouped by area, citing the runs and updates it rests on, with every earlier version kept.
  // A claim stays current until a newer one supersedes it or it is marked historical.
  import { onMount, tick, untrack } from 'svelte';
  import {
    Button,
    InlineNotification,
    Modal,
    RadioButton,
    RadioButtonGroup,
    Select,
    SelectItem,
    Tag,
    TextArea,
    TextInput,
  } from 'carbon-components-svelte';
  import Add from 'carbon-icons-svelte/lib/Add.svelte';
  import CheckmarkFilled from 'carbon-icons-svelte/lib/CheckmarkFilled.svelte';
  import ChevronDown from 'carbon-icons-svelte/lib/ChevronDown.svelte';
  import ChevronRight from 'carbon-icons-svelte/lib/ChevronRight.svelte';
  import Close from 'carbon-icons-svelte/lib/Close.svelte';
  import Edit from 'carbon-icons-svelte/lib/Edit.svelte';
  import Filter from 'carbon-icons-svelte/lib/Filter.svelte';
  import History from 'carbon-icons-svelte/lib/History.svelte';
  import Misuse from 'carbon-icons-svelte/lib/Misuse.svelte';
  import TrashCan from 'carbon-icons-svelte/lib/TrashCan.svelte';
  import MarkdownIt from 'markdown-it';
  import Choice from './Choice.svelte';
  import ContextPopover from './ContextPopover.svelte';
  import LedgerSource from './LedgerSource.svelte';
  import ListSortControl from './ListSortControl.svelte';
  import PageRail from './PageRail.svelte';
  import ReportPanelEditor from './ReportPanelEditor.svelte';
  import ReportPanels from './ReportPanels.svelte';
  import RunName from './RunName.svelte';
  import SidebarResize from './SidebarResize.svelte';
  import StudyChip from './StudyChip.svelte';
  import { ApiError, api, apiMessage, tool } from './api';
  import { date, dateMinute, number, t, type Message, type MessageKey } from './i18n';
  import type { Claim, ClaimStatus, ClaimValidity, StudySummary } from './lineage-graph';
  import { readSort, syncSortParam, timeComparator } from './list-sort';
  import { buildRefIndex, embeddedIds, linkify, markdownEnv, splitEmbeds } from './report-markdown';
  import { defaultClaimPanels, storable, type ReportPanel } from './report-panels';
  import { pageURL } from './routes';
  import { runColors } from './run-name';
  import { loadWidth } from './sidebar-width';
  import type { Plugin, Run } from './types';
  import { filterChoice, interceptLink, resultCount, runChoices, runURL, slug } from './ui';

  let {
    project,
    runs,
    plugins,
    dark,
    rail,
    narrow = false,
    onRun,
    onPage,
  }: {
    project: string;
    runs: Run[];
    plugins: Plugin[];
    dark: boolean;
    /** The header rail for the page's controls (PageRail.svelte). */
    rail?: HTMLElement;
    /** A phone-width window: filters move into a popover and buttons show as icons. */
    narrow?: boolean;
    onRun: (run: Run, tab?: string) => void;
    /** Opens another project page, such as a study on the Studies page. */
    onPage: (page: string, params?: Record<string, string>) => void;
  } = $props();

  type ValidityFilter = ClaimValidity | 'all';
  type TypeFilter = ClaimStatus | 'all';
  const validityLabels: Record<ClaimValidity, MessageKey> = {
    current: 'knowledge.validity.current',
    superseded: 'knowledge.validity.superseded',
    historical: 'knowledge.validity.historical',
  };
  const statusLabels: Record<ClaimStatus, MessageKey> = {
    established: 'knowledge.status.established',
    ruled_out: 'knowledge.status.ruledOut',
  };
  const validities = ['current', 'superseded', 'historical'] as const,
    statuses = ['established', 'ruled_out'] as const;
  const markdown = new MarkdownIt({ html: false, linkify: true, breaks: false });
  // Names of runs, claims and studies in claim text link to them (report-markdown.ts).
  linkify(markdown, () => refs, {
    href: (kind, id) =>
      pageURL(project, kind === 'claim' ? 'knowledge' : 'studies') +
      (kind === 'claim' ? '?claim=' : '?study=') +
      encodeURIComponent(id),
  });

  // The reading pane's width, dragged at its edge (SidebarResize).
  let layout = $state<HTMLElement>(),
    readerWidth = $state(loadWidth('knowledge-reader'));
  let claims = $state<Claim[] | null>(null),
    areas = $state<string[]>([]),
    studies = $state<StudySummary[]>([]),
    error = $state<Message>(''),
    search = $state(''),
    validity = $state<ValidityFilter>('current'),
    // null: every area; '': claims with no area.
    area = $state<string | null>(null),
    type = $state<TypeFilter>('all'),
    // `?sort=` lists the claims by when each was last modified or created, without area groups.
    sort = $state(readSort(new URL(location.href).searchParams.get('sort'))),
    // The claim in the reading pane, kept in the URL so links (a run's claims) open it.
    open = $state(new URL(location.href).searchParams.get('claim') || ''),
    checked = $state<Set<string>>(new Set());
  const runById = $derived(new Map(runs.map((run) => [run.id, run])));
  const claimById = $derived(new Map((claims ?? []).map((claim) => [claim.id, claim])));
  const studyById = $derived(new Map(studies.map((study) => [study.id, study])));
  const refs = $derived(
    buildRefIndex(
      runs,
      (claims ?? []).map((claim) => claim.id),
      studies.map((study) => study.id),
      (run) => runURL(run),
    ),
  );
  /** A run's full ID from a full ID or the last segment of one within this project. */
  const fullRunId = (id: string) => (id.includes('/') ? id : project + '/' + id);

  // Collapsed area groups, remembered per project in this browser (a per-viewer convenience).
  const collapsedKey = 'randl.knowledge-collapsed:' + untrack(() => project);
  let collapsed = $state<Set<string>>(
    (() => {
      try {
        const value = JSON.parse(localStorage.getItem(collapsedKey) || '[]');
        return new Set(Array.isArray(value) ? value.map(String) : []);
      } catch {
        return new Set<string>();
      }
    })(),
  );
  function toggleGroup(name: string) {
    const next = new Set(collapsed);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    collapsed = next;
    try {
      localStorage.setItem(collapsedKey, JSON.stringify([...next]));
    } catch {
      // Not remembered; the groups stay as they are until the page reloads.
    }
  }

  async function load() {
    try {
      const result = await tool('knowledge_list', { project });
      claims = result.claims as Claim[];
      error = '';
      // Checked claims that no longer exist drop out of the selection.
      const ids = new Set(claims.map((claim) => claim.id));
      if ([...checked].some((id) => !ids.has(id)))
        checked = new Set([...checked].filter((id) => ids.has(id)));
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  // The list waits for the areas too, so its groups appear once, in the project's order.
  let areasLoaded = $state(false);
  async function loadAreas() {
    try {
      areas = (await tool('project_areas_get', { id: project })).areas;
    } catch {
      areas = [];
    } finally {
      areasLoaded = true;
    }
  }
  async function loadStudies() {
    try {
      studies = (await tool('studies_list', { project })).studies;
    } catch {
      studies = [];
    }
  }
  onMount(() => {
    void Promise.all([load(), loadAreas(), loadStudies()]).then(async () => {
      const url = new URL(location.href);
      if (url.searchParams.get('new') === '1') {
        const study = url.searchParams.get('study') || '',
          areaParam = url.searchParams.get('area') || '',
          cite = (url.searchParams.get('cite') || '').split(',').filter(Boolean);
        for (const name of ['new', 'study', 'area', 'cite']) url.searchParams.delete(name);
        window.history.replaceState(window.history.state, '', url);
        edit(undefined, {
          study_id: study || null,
          area: areas.includes(areaParam) ? areaParam : '',
          citations: cite.map((run) => ({ run: fullRunId(run) })),
        });
      }
      if (open) await reveal(open);
    });
  });
  $effect(() => {
    const url = new URL(location.href);
    if ((url.searchParams.get('claim') || '') === open) return;
    if (open) url.searchParams.set('claim', open);
    else url.searchParams.delete('claim');
    window.history.replaceState(window.history.state, '', url);
  });
  $effect(() => syncSortParam(sort));

  /** Opens a claim and makes its row visible: filters that hide it widen, its group opens. */
  async function reveal(id: string) {
    const claim = claimById.get(id);
    open = id;
    if (!claim) return;
    if (!matches(claim, { validity, area, type, words: words(search) })) {
      search = '';
      area = null;
      type = 'all';
      if (validity !== 'all' && validity !== claim.validity) validity = 'all';
    }
    if (sort.field === 'default' && collapsed.has(claim.area)) toggleGroup(claim.area);
    await tick();
    rowOf(id)?.scrollIntoView({ block: 'center' });
  }

  // Each claim with its search text, lowercased once per load.
  let indexed = $derived(
    (claims ?? []).map((claim) => ({
      claim,
      text: [claim.id, claim.title, claim.area, claim.body, claim.by, claim.legacy_topic]
        .join('\n')
        .toLowerCase(),
    })),
  );
  let searchText = $derived(new Map(indexed.map(({ claim, text }) => [claim.id, text])));
  const words = (text: string) => text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  type Filters = {
    validity: ValidityFilter;
    area: string | null;
    type: TypeFilter;
    words: string[];
  };
  function matches(claim: Claim, filters: Filters) {
    const text = searchText.get(claim.id) ?? '';
    return (
      (filters.validity === 'all' || claim.validity === filters.validity) &&
      (filters.area === null || claim.area === filters.area) &&
      (filters.type === 'all' || claim.status === filters.type) &&
      filters.words.every((word) => text.includes(word))
    );
  }
  let filters = $derived<Filters>({ validity, area, type, words: words(search) });
  // Areas in the project's order, then any others in use, then the unassigned claims.
  let areaRank = $derived.by(() => {
    const rank = new Map(areas.map((name, index) => [name, index]));
    const others = [...new Set((claims ?? []).map((claim) => claim.area))]
      .filter((name) => name && !rank.has(name))
      .sort((a, b) => a.localeCompare(b));
    for (const name of others) rank.set(name, rank.size);
    rank.set('', rank.size);
    return rank;
  });
  let areaNames = $derived([...areaRank.keys()].filter(Boolean));
  let shown = $derived(
    (claims ?? [])
      .filter((claim) => matches(claim, filters))
      .sort(
        timeComparator(sort) ??
          ((a, b) =>
            (areaRank.get(a.area) ?? 0) - (areaRank.get(b.area) ?? 0) ||
            (a.status === b.status ? 0 : a.status === 'established' ? -1 : 1) ||
            b.created - a.created),
      ),
  );
  // Each filter's choices count the claims the other filters leave.
  function countBy<K extends string>(key: (claim: Claim) => K, without: Partial<Filters>) {
    const counts = new Map<K, number>(),
      others = { ...filters, ...without };
    for (const claim of claims ?? [])
      if (matches(claim, others)) counts.set(key(claim), (counts.get(key(claim)) ?? 0) + 1);
    return counts;
  }
  let validityCounts = $derived(countBy((claim) => claim.validity, { validity: 'all' }));
  let areaCounts = $derived(countBy((claim) => claim.area, { area: null }));
  let typeCounts = $derived(countBy((claim) => claim.status, { type: 'all' }));
  const sum = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);

  // Area groups in the page's own order; one list without a heading (area null) by time.
  let groups = $derived.by(() => {
    const result: { area: string | null; claims: Claim[] }[] = [];
    if (sort.field !== 'default') return shown.length ? [{ area: null, claims: shown }] : result;
    for (const claim of shown) {
      const last = result.at(-1);
      if (last && last.area === claim.area) last.claims.push(claim);
      else result.push({ area: claim.area, claims: [claim] });
    }
    return result;
  });
  // The rows in open groups, in order: what the keyboard and Select all walk.
  let rows = $derived(
    groups
      .filter((group) => group.area === null || !collapsed.has(group.area))
      .flatMap((group) => group.claims),
  );
  // The row Tab reaches: the open claim when it is listed, else the first row.
  let tabStop = $derived(rows.some((claim) => claim.id === open) ? open : rows[0]?.id);
  let current = $derived(open ? (claimById.get(open) ?? null) : null);

  // Selection for bulk actions.
  let checkedShown = $derived(shown.filter((claim) => checked.has(claim.id)));
  function check(id: string, on: boolean) {
    const next = new Set(checked);
    if (on) next.add(id);
    else next.delete(id);
    checked = next;
  }
  function checkAll(on: boolean) {
    checked = on ? new Set(rows.map((claim) => claim.id)) : new Set();
  }
  let busy = $state(false),
    confirmDelete = $state(false);
  /** Applies one change to each checked claim in turn, then reloads; names any that failed. */
  async function bulk(change: (claim: Claim) => Promise<unknown>) {
    busy = true;
    const failed: string[] = [];
    for (const claim of checkedShown)
      try {
        await change(claim);
      } catch {
        failed.push(claim.title);
      }
    await load();
    checked = new Set();
    busy = false;
    if (failed.length)
      error = {
        key: 'knowledge.bulk.failed',
        values: { count: failed.length, titles: failed.join(', ') },
      };
  }
  const setValidity = (next: ClaimValidity) =>
    bulk((claim) =>
      claim.validity === next ? Promise.resolve() : tool('claim_save', validityChange(claim, next)),
    );
  /** A validity change; a claim made current again no longer points at a replacement. */
  const validityChange = (claim: Claim, next: ClaimValidity) => ({
    project,
    id: claim.id,
    validity: next,
    ...(next === 'current' && claim.superseded_by ? { superseded_by: null } : {}),
    version: claim.version,
  });
  async function deleteChecked() {
    confirmDelete = false;
    const removed = new Set(checkedShown.map((claim) => claim.id));
    await bulk((claim) => tool('claim_delete', { project, id: claim.id }));
    if (removed.has(open)) open = '';
  }

  // Keyboard: arrows move through the open groups and open each claim, Space checks it, Home
  // and End jump; `/` searches. Keys typed into a field are left alone.
  const rowOf = (id: string) =>
    document.querySelector<HTMLElement>(`[data-claim="${CSS.escape(id)}"]`);
  function openAt(index: number) {
    const claim = rows[Math.max(0, Math.min(rows.length - 1, index))];
    if (!claim) return;
    open = claim.id;
    void tick().then(() => rowOf(claim.id)?.focus());
  }
  function rowKey(event: KeyboardEvent, claim: Claim) {
    if (event.target !== event.currentTarget) return;
    const at = rows.indexOf(claim);
    if (event.key === 'ArrowDown') openAt(at + 1);
    else if (event.key === 'ArrowUp') openAt(at - 1);
    else if (event.key === 'Home') openAt(0);
    else if (event.key === 'End') openAt(rows.length - 1);
    else if (event.key === ' ') check(claim.id, !checked.has(claim.id));
    else if (event.key === 'Enter') open = claim.id;
    else return;
    event.preventDefault();
  }
  let filtersAnchor = $state<HTMLElement | null>(null);
  // Below Carbon's large breakpoint the three filters no longer fit the header beside the page
  // name and actions, so they open from an icon as on phones.
  const compactQuery = matchMedia('(max-width: 1055px)');
  let compact = $state(compactQuery.matches);
  onMount(() => {
    const change = () => (compact = compactQuery.matches);
    compactQuery.addEventListener('change', change);
    return () => compactQuery.removeEventListener('change', change);
  });
  function pageKey(event: KeyboardEvent) {
    const target = event.target as HTMLElement;
    if (target.closest('input, textarea, select, [contenteditable], [role="dialog"]')) return;
    if (event.key === '/') {
      event.preventDefault();
      // The header search is an icon until opened.
      document.querySelector<HTMLElement>('.page-rail-search .bx--search-magnifier')?.click();
      void tick().then(() =>
        document.querySelector<HTMLInputElement>('.page-rail-search input')?.focus(),
      );
    } else if (event.key === 'Escape' && checked.size) checked = new Set();
  }

  // The reader's chart: the project's primary metric (the Lineage metric) on every cited run,
  // each cited update marked.
  let primary = $state<{ metric: string; progressKey: string } | null>(null);
  let lineChart = $derived(plugins.find((plugin) => plugin.id === 'line' && plugin.enabled));
  onMount(() => {
    tool('project_lineage_settings_get', { id: project }).then(
      (settings) => (primary = settings),
      () => (primary = null),
    );
  });
  // Whether each cited run logged the primary metric: runs that did not are named in a note,
  // not drawn as empty lines.
  let logged = $state<Record<string, boolean>>({});
  let citedRuns = $derived(
    [...new Set((current?.citations ?? []).map((citation) => citation.run))]
      .map((id) => runById.get(id))
      .filter((run): run is Run => !!run),
  );
  $effect(() => {
    const metric = primary?.metric,
      ids = citedRuns.map((run) => run.id).filter((id) => !(id in untrack(() => logged)));
    if (!metric || !ids.length) return;
    for (const id of ids)
      api('/api/metrics', { runs: [id] }).then(
        (result) => (logged = { ...logged, [id]: (result.metrics ?? []).includes(metric) }),
        () => (logged = { ...logged, [id]: true }),
      );
  });
  let chartRuns = $derived(citedRuns.filter((run) => logged[run.id] === true));
  let unloggedRuns = $derived(citedRuns.filter((run) => logged[run.id] === false));
  /** One mark per cited update, named by the runs that cite it there. */
  let marks = $derived.by(() => {
    const charted = new Set(chartRuns.map((run) => run.id)),
      byUpdate = new Map<number, string[]>();
    for (const citation of current?.citations ?? []) {
      if (citation.update === undefined || !charted.has(citation.run)) continue;
      const name = runById.get(citation.run)?.display_name ?? citation.run,
        names = byUpdate.get(citation.update) ?? [];
      if (!names.includes(name)) names.push(name);
      byUpdate.set(citation.update, names);
    }
    return [...byUpdate].map(([x, names]) => {
      const label = names.join(', ');
      return { x, label: label.length > 28 ? label.slice(0, 27) + '…' : label };
    });
  });

  // The reader's panels (docs/guides/ledger.md): the claim's own, else the primary metric over
  // the cited runs that logged it. The body embeds some with `::panel[ID]` lines; the rest
  // follow it. Cited updates are marked on panels over the progress key (never stored).
  let stored = $state<{ claim: string; version: number; panels: ReportPanel[] } | null>(null);
  $effect(() => {
    const claim = current;
    if (!claim) return;
    const listed = (claim as Claim & { panels?: ReportPanel[] }).panels;
    if (Array.isArray(listed)) {
      stored = { claim: claim.id, version: claim.version, panels: listed };
      return;
    }
    const known = untrack(() => stored);
    if (known?.claim === claim.id && known.version === claim.version) return;
    tool('claim_get', { project, id: claim.id }).then(
      (result) => {
        if (current?.id === claim.id)
          stored = {
            claim: claim.id,
            version: result.claim.version,
            panels: result.claim.panels ?? [],
          };
      },
      () => (stored = { claim: claim.id, version: claim.version, panels: [] }),
    );
  });
  let ownPanels = $derived(stored && stored.claim === current?.id ? stored.panels : null);
  let usingDefaults = $derived(!!ownPanels && !ownPanels.length);
  let defaultPanels = $derived(
    primary?.metric && lineChart && chartRuns.length
      ? defaultClaimPanels(primary.metric, primary)
      : [],
  );
  let reportPanels = $derived(
    (ownPanels?.length ? ownPanels : defaultPanels).map((panel) =>
      marks.length && primary?.progressKey && panel.settings?.xAxis === primary.progressKey
        ? { ...panel, settings: { ...panel.settings, marks } }
        : panel,
    ),
  );
  let bodyChunks = $derived(current ? splitEmbeds(current.body) : []);
  // Rendered chunk by chunk, so reference-style links resolve across embed lines.
  let bodyEnv = $derived(markdownEnv(markdown, bodyChunks));
  let gridIds = $derived.by(() => {
    const embedded = current ? embeddedIds(current.body) : new Set<string>();
    return reportPanels.filter((panel) => !embedded.has(panel.id)).map((panel) => panel.id);
  });
  let panelEditorOpen = $state(false),
    editingPanel = $state<ReportPanel | null>(null);
  function editPanel(panel: ReportPanel | null) {
    editingPanel = panel;
    panelEditorOpen = true;
  }
  /**
   * One panel write of this page, made while the claim was at `version`; the version after it.
   * Panel writes have no version check, so an open edit begun on `version` moves on with a write
   * that made exactly the next version: only a change made elsewhere makes it conflict.
   */
  async function panelWrite(
    name: 'claim_panel_save' | 'claim_panel_remove',
    args: { id: string; panel: ReportPanel | string; position?: number },
    version: number,
  ): Promise<number> {
    const result = await tool(name, { project, ...args }),
      next = result.claim?.version;
    if (typeof next !== 'number') return version;
    if (
      result.status === 'updated' &&
      next === version + 1 &&
      draft?.version === version &&
      draft.id === args.id
    )
      draft.version = next;
    return next;
  }
  /**
   * Saves one panel; a claim showing the default chart stores it first, so it stays, a changed
   * one in its own place.
   */
  async function savePanel(panel: ReportPanel, position?: number) {
    const claim = current;
    if (!claim) return;
    const place = usingDefaults ? defaultPanels.findIndex((item) => item.id === panel.id) : -1;
    let version = claim.version;
    if (usingDefaults)
      for (const fallback of defaultPanels)
        if (fallback.id !== panel.id)
          version = await panelWrite(
            'claim_panel_save',
            { id: claim.id, panel: storable(fallback) },
            version,
          );
    position ??= place >= 0 ? place : undefined;
    await panelWrite(
      'claim_panel_save',
      { id: claim.id, panel: storable(panel), ...(position === undefined ? {} : { position }) },
      version,
    );
    await load();
  }
  /**
   * Removes one panel; removing a default chart stores the others. A lone default chart offers
   * no Delete, since it shows while the claim stores no panels.
   */
  async function removePanel(id: string) {
    const claim = current;
    if (!claim) return;
    let version = claim.version;
    if (usingDefaults)
      for (const fallback of defaultPanels)
        if (fallback.id !== id)
          version = await panelWrite(
            'claim_panel_save',
            { id: claim.id, panel: storable(fallback) },
            version,
          );
    if (!usingDefaults)
      await panelWrite('claim_panel_remove', { id: claim.id, panel: id }, version);
    await load();
  }
  /** Opens references in claim text in place: runs, claims and studies. */
  function followReference(event: MouseEvent) {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[data-ref-kind]');
    if (!link) return;
    const id = link.dataset.refId ?? '',
      run = runById.get(id);
    if (link.dataset.refKind === 'run' && !run) return;
    interceptLink(event, () => {
      if (run) onRun(run);
      else if (link.dataset.refKind === 'claim') void reveal(id);
      else if (link.dataset.refKind === 'study') openStudy(id);
    });
  }
  /** A claim's text without its panel embeds, where no panels are drawn (earlier versions). */
  const withoutEmbeds = (body: string) =>
    splitEmbeds(body)
      .flatMap((chunk) => (chunk.kind === 'markdown' ? [chunk.text] : []))
      .join('\n\n');

  // Changing one claim's validity from the reader; a newer version from elsewhere is refused.
  let validityError = $state<Message>(''),
    validityConflict = $state(false),
    validityAttempts = $state(0);
  async function changeValidity(claim: Claim, next: ClaimValidity) {
    if (claim.validity === next) return;
    validityError = '';
    validityConflict = false;
    try {
      await tool('claim_save', validityChange(claim, next));
      await load();
    } catch (reason) {
      validityError = apiMessage(reason);
      validityConflict = reason instanceof ApiError && reason.code === 'CLAIM_CONFLICT';
    } finally {
      validityAttempts++;
    }
  }
  $effect(() => {
    void open;
    validityError = '';
    validityConflict = false;
  });

  // Editing: a draft of one claim; saving checks that nobody changed it meanwhile.
  type DraftCitation = { run: string; update: string; note: string };
  type Draft = {
    id: string;
    title: string;
    body: string;
    area: string;
    status: ClaimStatus;
    validity: ClaimValidity;
    study: string;
    citations: DraftCitation[];
    /** Whether the saved claim points at a replacement. */
    superseded: boolean;
    version: number | null;
  };
  let draft = $state<Draft | null>(null),
    saving = $state(false),
    editError = $state<Message>(''),
    editConflict = $state(false);
  const draftOf = (claim: Claim): Draft => ({
    id: claim.id,
    title: claim.title,
    body: claim.body,
    area: claim.area,
    status: claim.status,
    validity: claim.validity,
    study: claim.study_id ?? '',
    superseded: !!claim.superseded_by,
    citations: claim.citations.map((citation) => ({
      run: citation.run,
      update: citation.update === undefined ? '' : String(citation.update),
      note: citation.note ?? '',
    })),
    version: claim.version,
  });
  function edit(claim?: Claim, prefill: Partial<Claim> = {}) {
    editError = '';
    editConflict = false;
    draft = claim
      ? draftOf(claim)
      : draftOf({
          id: '',
          title: '',
          body: '',
          area: '',
          status: 'established',
          validity: 'current',
          study_id: null,
          citations: [],
          ...prefill,
        } as Claim);
    if (!claim) draft.version = null;
  }
  async function save() {
    if (!draft) return;
    saving = true;
    editError = '';
    editConflict = false;
    try {
      // A title with no ASCII letters or digits gives no slug, so such claims get a random id.
      const id =
        draft.version === null
          ? draft.id.trim() || slug(draft.title) || 'claim-' + crypto.randomUUID().slice(0, 8)
          : draft.id;
      await tool('claim_save', {
        project,
        id,
        area: draft.area,
        title: draft.title.trim(),
        body: draft.body,
        status: draft.status,
        validity: draft.validity,
        // A claim made current again no longer points at a replacement.
        ...(draft.validity === 'current' && draft.superseded ? { superseded_by: null } : {}),
        study_id: draft.study || null,
        citations: draft.citations
          .filter((citation) => citation.run)
          .map((citation) => ({
            run: citation.run,
            ...(citation.update.trim() ? { update: Number(citation.update) } : {}),
            ...(citation.note.trim() ? { note: citation.note.trim() } : {}),
          })),
        version: draft.version ?? 0,
      });
      draft = null;
      await load();
      await reveal(id);
    } catch (reason) {
      editError = apiMessage(reason);
      editConflict = reason instanceof ApiError && reason.code === 'CLAIM_CONFLICT';
    } finally {
      saving = false;
    }
  }
  /** Replaces the draft with the saved claim, after a conflict the reader chose to resolve. */
  async function reloadDraft() {
    if (!draft) return;
    const id = draft.version === null ? draft.id.trim() || slug(draft.title) : draft.id;
    try {
      const result = await tool('claim_get', { project, id });
      draft = draftOf(result.claim);
      editError = '';
      editConflict = false;
      await load();
    } catch (reason) {
      editError = apiMessage(reason);
    }
  }
  async function remove() {
    if (!draft || draft.version === null) return;
    saving = true;
    try {
      await tool('claim_delete', { project, id: draft.id });
      if (open === draft.id) open = '';
      draft = null;
      await load();
    } catch (reason) {
      editError = apiMessage(reason);
    } finally {
      saving = false;
    }
  }
  let validDraft = $derived(
    !!draft &&
      !!draft.title.trim() &&
      draft.citations.every(
        (citation) => !citation.update.trim() || Number.isFinite(Number(citation.update)),
      ),
  );
  let runItems = $derived(runChoices(runs));
  let studyItems = $derived(
    studies.map((study) => ({ id: study.id, text: study.title || study.id })),
  );

  // Superseding: a new claim takes this one's place; the old one stays, marked superseded.
  type Replacement = { from: Claim; id: string; title: string; body: string };
  let replacement = $state<Replacement | null>(null),
    superseding = $state(false),
    supersedeError = $state<Message>('');
  function supersede(claim: Claim) {
    supersedeError = '';
    let next = 2,
      id = claim.id.replace(/-\d+$/, '');
    while (claimById.has(id + '-' + next)) next++;
    replacement = { from: claim, id: id + '-' + next, title: claim.title, body: claim.body };
  }
  async function submitSupersede() {
    if (!replacement) return;
    superseding = true;
    supersedeError = '';
    const id = replacement.id.trim();
    try {
      await tool('claim_supersede', {
        project,
        id: replacement.from.id,
        new_id: id,
        title: replacement.title.trim(),
        body: replacement.body,
      });
      replacement = null;
      await load();
      await reveal(id);
    } catch (reason) {
      supersedeError = apiMessage(reason);
    } finally {
      superseding = false;
    }
  }

  // Earlier versions of one claim.
  type Version = { version: number; by: string; time: number; record: Claim };
  let history = $state<{ claim: Claim; versions: Version[]; shown: number } | null>(null);
  async function openHistory(claim: Claim) {
    try {
      const result = await tool('claim_get', { project, id: claim.id });
      history = { claim, versions: result.versions, shown: result.versions[0]?.version ?? 0 };
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  let historyOpen = $state(false);
  $effect(() => {
    historyOpen = !!history;
  });
  const areaLabel = (name: string) => name || $t('knowledge.area.unassigned');
  const openStudy = (id: string) => onPage('studies', { study: id });
</script>

<svelte:window onkeydown={pageKey} />

{#snippet polarity(status: ClaimStatus)}<span
    class="knowledge-polarity status-{status}"
    role="img"
    aria-label={$t(statusLabels[status])}
    title={$t(statusLabels[status])}
    >{#if status === 'established'}<CheckmarkFilled size={16} />{:else}<Misuse
        size={16}
      />{/if}</span
  >{/snippet}

{#snippet claimLink(id: string)}{@const target = claimById.get(id)}<button
    type="button"
    class="lineage-link"
    onclick={() => void reveal(id)}>{target?.title ?? id}</button
  >{/snippet}

{#snippet panelSet(layout: 'grid' | 'row', ids: string[])}<ReportPanels
    panels={reportPanels}
    {ids}
    {layout}
    defaultRuns={usingDefaults ? chartRuns : citedRuns}
    allRuns={runById}
    {plugins}
    {dark}
    colors={$runColors}
    settings={primary}
    editable
    onsave={savePanel}
    onremove={removePanel}
    removable={!usingDefaults || defaultPanels.length > 1}
    onedit={editPanel}
    refs={() => refs}
  />{/snippet}

{#snippet reader(claim: Claim)}{@const recipe = claim.recipe_run
    ? runById.get(claim.recipe_run)
    : undefined}
  <article class="knowledge-claim" aria-labelledby="knowledge-claim-title">
    <header class="knowledge-claim-header">
      <h2 id="knowledge-claim-title">{claim.title}</h2>
      <span class="knowledge-claim-actions">
        <Button
          kind="ghost"
          size="small"
          icon={History}
          iconDescription={$t('knowledge.history.open')}
          tooltipPosition="bottom"
          on:click={() => openHistory(claim)}
        /><Button
          kind="ghost"
          size="small"
          icon={Edit}
          iconDescription={$t('knowledge.edit.open')}
          tooltipPosition="bottom"
          tooltipAlignment="end"
          on:click={() => edit(claim)}
        /><Button
          kind="ghost"
          size="small"
          icon={Close}
          iconDescription={$t('knowledge.reader.close')}
          tooltipPosition="bottom"
          tooltipAlignment="end"
          on:click={() => (open = '')}
        />
      </span>
    </header>
    {#if claim.validity === 'superseded'}<div class="knowledge-banner" role="note">
        <strong>{$t('knowledge.reader.superseded')}</strong>
        {#if claim.superseded_by}<span
            >{$t('knowledge.reader.supersededBy')}
            {@render claimLink(claim.superseded_by)}</span
          >{/if}
      </div>{/if}
    <p class="knowledge-meta">
      <Tag size="sm" type={claim.status === 'ruled_out' ? 'red' : 'green'}
        >{$t(statusLabels[claim.status])}</Tag
      >
      <span>{areaLabel(claim.area)}</span>
      <span
        >{$t('knowledge.meta', {
          version: claim.version,
          date: $date(claim.updated),
        })}{claim.by ? ' · ' + claim.by : ''}</span
      >
    </p>
    <div class="knowledge-controls">
      <!-- Redrawn after each attempt, so a refused change shows the saved validity again. -->
      {#key validityAttempts}<Select
          size="sm"
          inline
          labelText={$t('knowledge.edit.validity')}
          selected={claim.validity}
          on:change={(event) =>
            void changeValidity(claim, (event.target as HTMLSelectElement).value as ClaimValidity)}
          ><SelectItem value="current" text={$t('knowledge.validity.current')} /><SelectItem
            value="historical"
            text={$t('knowledge.validity.historical')}
          />{#if claim.validity === 'superseded'}<SelectItem
              value="superseded"
              disabled
              text={$t('knowledge.validity.superseded')}
            />{/if}</Select
        >{/key}
      {#if claim.validity !== 'superseded'}<Button
          kind="tertiary"
          size="small"
          on:click={() => supersede(claim)}>{$t('knowledge.supersede.open')}</Button
        >{/if}
    </div>
    {#if validityError}<InlineNotification
        lowContrast
        kind="error"
        title={$t('knowledge.errors.saveFailed')}
        subtitle={$t(validityError)}
        closeButtonDescription={$t('common.notification.close')}
        on:close={() => (validityError = '')}
        >{#if validityConflict}<Button slot="actions" kind="ghost" size="small" on:click={load}
            >{$t('knowledge.edit.reload')}</Button
          >{/if}</InlineNotification
      >{/if}
    {#if claim.study_id || claim.supersedes.length}<dl class="knowledge-links">
        {#if claim.study_id}<div>
            <dt>{$t('knowledge.reader.study')}</dt>
            <dd>
              <StudyChip
                id={claim.study_id}
                title={studyById.get(claim.study_id)?.title}
                onopen={openStudy}
              />
            </dd>
          </div>{/if}
        {#if claim.supersedes.length}<div>
            <dt>{$t('knowledge.reader.supersedes')}</dt>
            <dd>
              <ul class="knowledge-supersedes">
                {#each claim.supersedes as id (id)}<li>{@render claimLink(id)}</li>{/each}
              </ul>
            </dd>
          </div>{/if}
      </dl>{/if}
    <!-- markdown-it escapes raw HTML (html: false), so its output is safe to insert. Links to
         runs, claims and studies open in place; each link is its own keyboard target. -->
    <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
    <div class="knowledge-body" onclick={followReference}>
      {#each bodyChunks as chunk, index (index)}{#if chunk.kind === 'markdown'}{@html markdown.render(
            chunk.text,
            bodyEnv,
          )}{:else if ownPanels}{@render panelSet('row', chunk.ids)}{/if}{/each}
    </div>
    {#if ownPanels}<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
      <section
        class="knowledge-section knowledge-panels"
        aria-labelledby="knowledge-panels-title"
        onclick={followReference}
      >
        <div class="knowledge-panels-head">
          <h3 id="knowledge-panels-title">{$t('knowledge.panels.title')}</h3>
          <Button kind="ghost" size="small" icon={Add} on:click={() => editPanel(null)}
            >{$t('knowledge.panels.add')}</Button
          >
        </div>
        {@render panelSet('grid', gridIds)}
        {#if usingDefaults && primary?.metric && unloggedRuns.length}<p class="knowledge-muted">
            {$t('knowledge.citation.noMetric', {
              metric: primary.metric,
              runs: unloggedRuns.map((run) => run.display_name).join(', '),
            })}
          </p>{/if}
      </section>{/if}
    {#if claim.citations.length}<section class="knowledge-section">
        <h3>{$t('knowledge.citations')}</h3>
        <ol class="knowledge-citations">
          {#each claim.citations as citation, position (position)}{@const cited = runById.get(
              citation.run,
            )}
            <li>
              <span class="knowledge-citation-head"
                >{#if cited}<RunName
                    id={cited.id}
                    name={cited.display_name}
                    href={runURL(cited)}
                    onclick={(event) => interceptLink(event, () => onRun(cited))}
                  />{:else}<RunName
                    id={citation.run}
                    name={citation.run}
                  />{/if}{#if citation.update !== undefined}<span class="knowledge-citation-at"
                    >@{$number(citation.update)}</span
                  >{/if}</span
              >
              {#if citation.note}<span class="knowledge-muted">{citation.note}</span>{/if}
            </li>{/each}
        </ol>
      </section>{/if}
    <section class="knowledge-section knowledge-provenance">
      <h3>{$t('knowledge.reader.provenance')}</h3>
      <dl class="knowledge-facts">
        <div>
          <dt>{$t('knowledge.reader.written')}</dt>
          <dd>
            {$date(claim.created)}{claim.created_by ? ' · ' + claim.created_by : ''}
          </dd>
        </div>
        {#if claim.recipe_run}<div>
            <dt>{$t('knowledge.reader.recipe')}</dt>
            <dd>
              {#if recipe}<RunName
                  id={recipe.id}
                  name={recipe.display_name}
                  href={runURL(recipe)}
                  onclick={(event) => interceptLink(event, () => onRun(recipe))}
                />{:else}<RunName id={claim.recipe_run} name={claim.recipe_run} />{/if}
            </dd>
          </div>{/if}
        {#if claim.source}<div>
            <dt>{$t('knowledge.reader.source')}</dt>
            <dd>
              <LedgerSource source={claim.source} />{#if claim.source.section}<span
                  class="knowledge-muted"
                >
                  · {claim.source.section}</span
                >{/if}
            </dd>
          </div>{/if}
        {#if claim.legacy_topic}<div>
            <dt>{$t('knowledge.reader.legacyTopic')}</dt>
            <dd>{claim.legacy_topic}</dd>
          </div>{/if}
      </dl>
    </section>
  </article>
{/snippet}

{#snippet filterSelects(inline: boolean)}<Select
    size="sm"
    {inline}
    hideLabel={inline}
    labelText={$t('knowledge.filter.validity')}
    selected={validity}
    on:change={(event) => (validity = (event.target as HTMLSelectElement).value as ValidityFilter)}
    >{#each validities as value (value)}<SelectItem
        {value}
        text={$t('knowledge.filter.option', {
          label: $t(validityLabels[value]),
          count: $number(validityCounts.get(value) ?? 0),
        })}
      />{/each}<SelectItem
      value="all"
      text={$t('knowledge.filter.option', {
        label: $t('knowledge.filter.allValidities'),
        count: $number(sum(validityCounts)),
      })}
    /></Select
  ><Select
    size="sm"
    {inline}
    hideLabel={inline}
    labelText={$t('knowledge.filter.area')}
    selected={area === null ? '*' : '=' + area}
    on:change={(event) => {
      const value = (event.target as HTMLSelectElement).value;
      area = value === '*' ? null : value.slice(1);
    }}
    ><SelectItem
      value="*"
      text={$t('knowledge.filter.option', {
        label: $t('knowledge.filter.allAreas'),
        count: $number(sum(areaCounts)),
      })}
    />{#each areaNames as name (name)}<SelectItem
        value={'=' + name}
        text={$t('knowledge.filter.option', {
          label: name,
          count: $number(areaCounts.get(name) ?? 0),
        })}
      />{/each}<SelectItem
      value="="
      text={$t('knowledge.filter.option', {
        label: $t('knowledge.area.unassigned'),
        count: $number(areaCounts.get('') ?? 0),
      })}
    /></Select
  ><Select
    size="sm"
    {inline}
    hideLabel={inline}
    labelText={$t('knowledge.filter.type')}
    selected={type}
    on:change={(event) => (type = (event.target as HTMLSelectElement).value as TypeFilter)}
    ><SelectItem
      value="all"
      text={$t('knowledge.filter.option', {
        label: $t('knowledge.filter.allTypes'),
        count: $number(sum(typeCounts)),
      })}
    />{#each statuses as value (value)}<SelectItem
        {value}
        text={$t('knowledge.filter.option', {
          label: $t(statusLabels[value]),
          count: $number(typeCounts.get(value) ?? 0),
        })}
      />{/each}</Select
  >{/snippet}

<PageRail
  target={rail}
  label={$t('knowledge.controls')}
  bind:search
  searchLabel={$t('knowledge.search')}
>
  {#if narrow || compact}<Button
      kind="ghost"
      size="small"
      icon={Filter}
      iconDescription={$t('knowledge.filter.open')}
      tooltipPosition="bottom"
      aria-haspopup="dialog"
      aria-expanded={!!filtersAnchor}
      on:click={(event) =>
        (filtersAnchor = filtersAnchor ? null : (event.currentTarget as HTMLElement))}
    />{:else}<span class="knowledge-filters">{@render filterSelects(true)}</span>{/if}
  <span class="page-rail-end"
    >{#if narrow}<Button
        size="small"
        icon={Add}
        iconDescription={$t('knowledge.edit.new')}
        tooltipPosition="bottom"
        tooltipAlignment="end"
        on:click={() => edit()}
      />{:else}<Button size="small" icon={Add} on:click={() => edit()}
        >{$t('knowledge.edit.new')}</Button
      >{/if}</span
  >
</PageRail>
{#if filtersAnchor}<ContextPopover
    anchor={filtersAnchor}
    title={$t('knowledge.filter.open')}
    onClose={() => (filtersAnchor = null)}
    width={300}><div class="form-stack">{@render filterSelects(false)}</div></ContextPopover
  >{/if}

<div class="knowledge-page" class:reading={!!current}>
  {#if error}<InlineNotification
      lowContrast
      kind="error"
      title={$t('knowledge.errors.loadFailed')}
      subtitle={$t(error)}
      closeButtonDescription={$t('common.notification.close')}
      on:close={() => (error = '')}
    />{/if}
  {#if claims === null || !areasLoaded}{#if !error}<p class="knowledge-muted knowledge-status">
        {$t('common.status.loading')}
      </p>{/if}
  {:else if !claims.length}<p class="empty-table">{$t('knowledge.empty')}</p>
  {:else}<div
      class="knowledge-layout"
      bind:this={layout}
      style:--knowledge-reader-width={readerWidth ? readerWidth + 'px' : undefined}
    >
      <section class="knowledge-list" aria-label={$t('knowledge.listLabel')}>
        <div class="knowledge-list-bar" class:active={checked.size > 0}>
          {#if checked.size}<span class="knowledge-bulk-count"
              >{$t('knowledge.bulk.selected', { count: checked.size })}</span
            >
            <Button
              kind="ghost"
              size="small"
              disabled={busy}
              on:click={() => setValidity('current')}>{$t('knowledge.bulk.markCurrent')}</Button
            ><Button
              kind="ghost"
              size="small"
              disabled={busy}
              on:click={() => setValidity('historical')}
              >{$t('knowledge.bulk.markHistorical')}</Button
            ><Button
              kind="ghost"
              size="small"
              icon={TrashCan}
              disabled={busy}
              on:click={() => (confirmDelete = true)}>{$t('knowledge.bulk.delete')}</Button
            ><Button kind="ghost" size="small" disabled={busy} on:click={() => checkAll(false)}
              >{$t('common.action.cancel')}</Button
            >
          {:else}{#if rows.length}<input
                type="checkbox"
                class="knowledge-check"
                aria-label={$t('knowledge.bulk.all')}
                checked={false}
                onchange={(event) => checkAll(event.currentTarget.checked)}
              />{/if}<span class="knowledge-muted"
              >{shown.length === claims.length
                ? $t('knowledge.count', { count: claims.length })
                : $t('knowledge.countFiltered', {
                    shown: $number(shown.length),
                    total: $number(claims.length),
                  })}</span
            ><ListSortControl
              bind:sort
              title={$t('knowledge.sort.title')}
              defaultLabel={$t('knowledge.sort.default')}
            />{/if}
        </div>
        {#if !shown.length}<p class="empty-table">{$t('knowledge.noMatches')}</p>
        {:else}<div class="knowledge-scroll">
            <table class="knowledge-table">
              <colgroup
                ><col class="knowledge-col-check" /><col class="knowledge-col-type" /><col
                /></colgroup
              >
              <thead class="bx--visually-hidden">
                <tr>
                  <th scope="col">{$t('knowledge.column.select')}</th>
                  <th scope="col">{$t('knowledge.column.type')}</th>
                  <th scope="col">{$t('knowledge.column.claim')}</th>
                </tr>
              </thead>
              {#each groups as group (group.area)}{@const groupArea = group.area}{@const closed =
                  groupArea !== null && collapsed.has(groupArea)}
                <tbody>
                  {#if groupArea !== null}<tr class="knowledge-group-row">
                      <th colspan="3" scope="rowgroup">
                        <button
                          type="button"
                          class="knowledge-group-toggle"
                          aria-expanded={!closed}
                          onclick={() => toggleGroup(groupArea)}
                          >{#if closed}<ChevronRight size={16} />{:else}<ChevronDown
                              size={16}
                            />{/if}<span class="knowledge-group-name">{areaLabel(groupArea)}</span
                          ><span class="knowledge-group-count">{$number(group.claims.length)}</span
                          ></button
                        >
                      </th>
                    </tr>{/if}
                  {#if !closed}{#each group.claims as claim (claim.id)}{@const recipe =
                        claim.recipe_run ? runById.get(claim.recipe_run) : undefined}<tr
                        data-claim={claim.id}
                        tabindex={claim.id === tabStop ? 0 : -1}
                        aria-selected={claim.id === open}
                        class:checked={checked.has(claim.id)}
                        class:ruled-out={claim.status === 'ruled_out'}
                        onclick={(event) => {
                          if (!(event.target as Element).closest('input, button, a'))
                            open = claim.id;
                        }}
                        onkeydown={(event) => rowKey(event, claim)}
                      >
                        <td class="knowledge-col-check">
                          <input
                            type="checkbox"
                            class="knowledge-check"
                            tabindex="-1"
                            aria-label={$t('knowledge.bulk.selectOne', { title: claim.title })}
                            checked={checked.has(claim.id)}
                            onchange={(event) => check(claim.id, event.currentTarget.checked)}
                          />
                        </td>
                        <td class="knowledge-col-type">{@render polarity(claim.status)}</td>
                        <td class="knowledge-col-claim">
                          <span class="knowledge-row-title">{claim.title}</span>
                          <span class="knowledge-row-meta"
                            >{#if claim.validity !== 'current'}<span class="knowledge-row-validity"
                                >{$t(validityLabels[claim.validity])}</span
                              >{/if}{#if claim.study_id}<StudyChip
                                id={claim.study_id}
                                title={studyById.get(claim.study_id)?.title}
                                onopen={openStudy}
                              />{/if}<span
                              >{$t('knowledge.row.citations', {
                                count: claim.citations.length,
                              })}</span
                            >{#if claim.recipe_run}<span
                                class="knowledge-row-recipe"
                                title={$t('knowledge.row.recipeHelp')}
                                >{$t('knowledge.row.recipe', {
                                  name:
                                    recipe?.display_name ??
                                    claim.recipe_run.split('/').at(-1) ??
                                    '',
                                })}</span
                              >{/if}{#if sort.field !== 'default'}<span
                                >{areaLabel(claim.area)}</span
                              ><span class="knowledge-row-time"
                                >{$t(
                                  sort.field === 'updated'
                                    ? 'common.listSort.updatedAt'
                                    : 'common.listSort.createdAt',
                                  { date: $dateMinute(claim[sort.field]) },
                                )}</span
                              >{/if}</span
                          >
                        </td>
                      </tr>{/each}{/if}
                </tbody>{/each}
            </table>
          </div>{/if}
      </section>
      {#if current}<div class="knowledge-reader">{@render reader(current)}</div>
        {#if !narrow}<SidebarResize
            id="knowledge-reader"
            label={$t('common.sidebar.resize')}
            min={320}
            width={() =>
              layout?.querySelector('.knowledge-reader')?.getBoundingClientRect().width ?? 480}
            max={() => (layout?.clientWidth ?? 1200) - 360}
            onresize={(next) => (readerWidth = next)}
          />{/if}{/if}
    </div>{/if}
</div>

{#if current}<ReportPanelEditor
    bind:open={panelEditorOpen}
    panel={editingPanel}
    taken={reportPanels.map((panel) => panel.id)}
    candidates={citedRuns}
    defaultRuns={usingDefaults ? chartRuns : citedRuns}
    allRuns={runById}
    {plugins}
    {dark}
    colors={$runColors}
    settings={primary}
    onsave={async (panel) => {
      await savePanel(panel);
      panelEditorOpen = false;
    }}
  />{/if}

{#if confirmDelete}<Modal
    open
    danger
    size="xs"
    modalHeading={$t('knowledge.bulk.deleteTitle', { count: checkedShown.length })}
    primaryButtonText={$t('knowledge.bulk.delete')}
    secondaryButtonText={$t('common.action.cancel')}
    iconDescription={$t('common.action.close')}
    on:click:button--secondary={() => (confirmDelete = false)}
    on:close={() => (confirmDelete = false)}
    on:submit={deleteChecked}
  >
    <p>{$t('knowledge.bulk.deleteBody', { count: checkedShown.length })}</p>
  </Modal>{/if}

{#if draft}<Modal
    open
    size="lg"
    hasScrollingContent
    iconDescription={$t('common.action.close')}
    modalHeading={draft.version === null ? $t('knowledge.edit.new') : $t('knowledge.edit.title')}
    primaryButtonText={saving ? $t('common.status.saving') : $t('knowledge.edit.save')}
    primaryButtonDisabled={saving || !validDraft}
    secondaryButtonText={$t('common.action.cancel')}
    on:click:button--secondary={() => (draft = null)}
    on:close={() => (draft = null)}
    on:submit={save}
  >
    <div class="form-stack">
      {#if editError}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('knowledge.errors.saveFailed')}
          subtitle={$t(editError)}
          >{#if editConflict}<Button slot="actions" kind="ghost" size="small" on:click={reloadDraft}
              >{$t('knowledge.edit.reload')}</Button
            >{/if}</InlineNotification
        >{/if}
      <TextInput labelText={$t('knowledge.edit.titleLabel')} bind:value={draft.title} />
      {#if draft.version === null}<TextInput
          labelText={$t('knowledge.edit.id')}
          helperText={$t('knowledge.edit.idHelp')}
          placeholder={slug(draft.title)}
          bind:value={draft.id}
        />{/if}
      <div class="knowledge-edit-row">
        <Select
          labelText={$t('knowledge.edit.area')}
          helperText={areas.length ? undefined : $t('knowledge.edit.areaHelp')}
          bind:selected={draft.area}
          ><SelectItem
            value=""
            text={$t('knowledge.area.unassigned')}
          />{#each areas as name (name)}<SelectItem
              value={name}
              text={name}
            />{/each}{#if draft.area && !areas.includes(draft.area)}<SelectItem
              value={draft.area}
              text={draft.area}
            />{/if}</Select
        >
        <Choice
          labelText={$t('knowledge.edit.study')}
          placeholder={$t('knowledge.edit.studyPlaceholder')}
          selectionClearedText={$t('common.combobox.selectionCleared')}
          filterResultsText={(count) => resultCount(count, $t)}
          translateWithId={(id) =>
            $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
          translateWithIdSelection={() => $t('common.combobox.clear')}
          shouldFilterItem={filterChoice}
          items={draft.study && !studyById.has(draft.study)
            ? [...studyItems, { id: draft.study, text: draft.study }]
            : studyItems}
          selectedId={draft.study || undefined}
          on:select={(event) => (draft!.study = String(event.detail.selectedId ?? ''))}
          on:clear={() => (draft!.study = '')}
        />
      </div>
      <div class="knowledge-edit-row">
        <RadioButtonGroup
          legendText={$t('knowledge.edit.status')}
          name="claim-status"
          selected={draft.status}
          on:change={(event) => (draft!.status = event.detail as ClaimStatus)}
          ><RadioButton
            value="established"
            labelText={$t('knowledge.status.established')}
          /><RadioButton
            value="ruled_out"
            labelText={$t('knowledge.status.ruledOut')}
          /></RadioButtonGroup
        >
        <RadioButtonGroup
          legendText={$t('knowledge.edit.validity')}
          name="claim-validity"
          selected={draft.validity}
          on:change={(event) => (draft!.validity = event.detail as ClaimValidity)}
          ><RadioButton value="current" labelText={$t('knowledge.validity.current')} /><RadioButton
            value="historical"
            labelText={$t('knowledge.validity.historical')}
          />{#if draft.validity === 'superseded'}<RadioButton
              value="superseded"
              disabled
              labelText={$t('knowledge.validity.superseded')}
            />{/if}</RadioButtonGroup
        >
      </div>
      <TextArea
        labelText={$t('knowledge.edit.body')}
        helperText={$t('knowledge.edit.bodyHelp')}
        rows={10}
        bind:value={draft.body}
      />
      <fieldset class="knowledge-citation-editor">
        <legend class="bx--label">{$t('knowledge.citations')}</legend>
        {#each draft.citations as citation, position (position)}<div class="knowledge-citation-row">
            <Choice
              labelText={$t('knowledge.edit.run')}
              placeholder={$t('knowledge.edit.runPlaceholder')}
              selectionClearedText={$t('common.combobox.selectionCleared')}
              filterResultsText={(count) => resultCount(count, $t)}
              translateWithId={(id) =>
                $t(id === 'open' ? 'common.combobox.open' : 'common.combobox.close')}
              translateWithIdSelection={() => $t('common.combobox.clear')}
              shouldFilterItem={filterChoice}
              items={runItems}
              selectedId={citation.run || undefined}
              on:select={(event) => (citation.run = String(event.detail.selectedId))}
            />
            <TextInput
              labelText={$t('knowledge.edit.update')}
              inputmode="numeric"
              bind:value={citation.update}
            />
            <TextInput labelText={$t('knowledge.edit.note')} bind:value={citation.note} />
            <Button
              kind="ghost"
              size="field"
              icon={TrashCan}
              iconDescription={$t('knowledge.edit.removeCitation')}
              on:click={() => draft!.citations.splice(position, 1)}
            />
          </div>{/each}
        <Button
          kind="ghost"
          size="small"
          icon={Add}
          on:click={() => draft!.citations.push({ run: '', update: '', note: '' })}
          >{$t('knowledge.edit.addCitation')}</Button
        >
      </fieldset>
      {#if draft.version !== null}<div>
          <Button kind="danger-ghost" size="small" icon={TrashCan} on:click={remove}
            >{$t('knowledge.edit.delete')}</Button
          >
        </div>{/if}
    </div>
  </Modal>{/if}

{#if replacement}<Modal
    open
    hasScrollingContent
    iconDescription={$t('common.action.close')}
    modalHeading={$t('knowledge.supersede.title', { title: replacement.from.title })}
    primaryButtonText={superseding ? $t('common.status.saving') : $t('knowledge.supersede.submit')}
    primaryButtonDisabled={superseding ||
      !replacement.id.trim() ||
      !replacement.title.trim() ||
      replacement.id.trim() === replacement.from.id}
    secondaryButtonText={$t('common.action.cancel')}
    on:click:button--secondary={() => (replacement = null)}
    on:close={() => (replacement = null)}
    on:submit={submitSupersede}
  >
    <div class="form-stack">
      <p>{$t('knowledge.supersede.help')}</p>
      {#if supersedeError}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('knowledge.errors.supersedeFailed')}
          subtitle={$t(supersedeError)}
        />{/if}
      <TextInput
        labelText={$t('knowledge.supersede.id')}
        bind:value={replacement.id}
        invalid={replacement.id.trim() === replacement.from.id}
        invalidText={$t('knowledge.supersede.sameId')}
      />
      <TextInput labelText={$t('knowledge.edit.titleLabel')} bind:value={replacement.title} />
      <TextArea
        labelText={$t('knowledge.edit.body')}
        helperText={$t('knowledge.edit.bodyHelp')}
        rows={10}
        bind:value={replacement.body}
      />
    </div>
  </Modal>{/if}

{#if history}<Modal
    passiveModal
    size="lg"
    bind:open={historyOpen}
    iconDescription={$t('common.action.close')}
    modalHeading={$t('knowledge.history.title', { title: history.claim.title })}
    on:close={() => (history = null)}
  >
    <div class="knowledge-history">
      <ol>
        {#each history.versions as version (version.version)}<li>
            <button
              type="button"
              class="lineage-link"
              aria-current={version.version === history.shown ? 'true' : undefined}
              onclick={() => (history!.shown = version.version)}
              >{$t('knowledge.history.version', {
                version: version.version,
                date: $date(version.time),
              })}</button
            >{version.by ? ' · ' + version.by : ''}
          </li>{/each}
      </ol>
      {#each history.versions.filter((version) => version.version === history!.shown) as version (version.version)}<article
        >
          <header class="knowledge-history-header">
            <h3>{version.record.title}</h3>
            {#if version.record.status === 'ruled_out'}<Tag size="sm" type="red"
                >{$t('knowledge.status.ruledOut')}</Tag
              >{/if}
          </header>
          <div class="knowledge-body">
            {@html markdown.render(withoutEmbeds(version.record.body ?? ''))}
          </div>
        </article>{/each}
    </div>
  </Modal>{/if}

<style>
  /* A grouped list beside a reading pane, each scrolling on its own. App marks the page's
     main element `knowledge-main`. */
  :global(.layered-shell > main.knowledge-main) {
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .knowledge-page {
    display: flex;
    flex: 1 1 auto;
    flex-direction: column;
    min-height: 0;
  }
  .knowledge-page > :global(.bx--inline-notification) {
    margin: 8px 16px 0;
  }
  .knowledge-status,
  .knowledge-page > :global(.empty-table) {
    padding: 16px;
  }
  .knowledge-layout {
    position: relative;
    display: grid;
    flex: 1 1 auto;
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }
  .knowledge-page.reading .knowledge-layout {
    --reader: min(max(320px, var(--knowledge-reader-width, 50%)), calc(100% - 360px));
    grid-template-columns: minmax(0, 1fr) var(--reader);
  }
  /* The reading pane's resize edge, over its left border. */
  .knowledge-layout > :global(.sidebar-resize.end) {
    left: auto;
    right: calc(var(--reader) - 4px);
  }
  .knowledge-list {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .knowledge-list-bar {
    display: flex;
    flex: none;
    align-items: center;
    gap: 4px 12px;
    min-height: 40px;
    padding: 0 8px 0 16px;
    border-bottom: 1px solid var(--cds-ui-03);
    font-size: 14px;
  }
  /* Inline filters shrink with an ellipsis rather than spilling under each other's chevrons. */
  .knowledge-filters {
    display: flex;
    flex: 0 1 auto;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .knowledge-filters :global(.bx--select-input__wrapper) {
    min-width: 0;
  }
  .knowledge-filters :global(.bx--select-input) {
    width: 100%;
    min-width: 5rem;
  }
  /* Carbon's batch actions: the bar turns into the actions while claims are checked. */
  .knowledge-list-bar.active {
    gap: 4px;
    color: var(--cds-text-04, #fff);
    background: var(--cds-interactive-01);
  }
  :global([theme='g90']) .knowledge-list-bar.active,
  :global([theme='g100']) .knowledge-list-bar.active {
    background: #0043ce;
  }
  .knowledge-list-bar.active :global(.bx--btn--ghost) {
    color: var(--cds-text-04, #fff);
  }
  .knowledge-list-bar.active :global(.bx--btn--ghost:hover) {
    background: color-mix(in srgb, #000 16%, transparent);
  }
  .knowledge-list-bar.active :global(.bx--btn--ghost .bx--btn__icon path) {
    fill: currentColor;
  }
  .knowledge-bulk-count {
    margin-right: auto;
  }
  .knowledge-scroll {
    flex: 1 1 auto;
    min-height: 0;
    overflow: auto;
  }
  .knowledge-table {
    width: 100%;
    table-layout: fixed;
    border-collapse: collapse;
    font-size: 14px;
  }
  .knowledge-group-row th {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 0;
    background: var(--cds-ui-03);
  }
  .knowledge-group-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 32px;
    padding: 0 16px;
    border: 0;
    font: inherit;
    font-size: 14px;
    font-weight: 600;
    text-align: left;
    color: var(--cds-text-01);
    background: none;
    cursor: pointer;
  }
  .knowledge-group-toggle:hover {
    background: var(--cds-hover-selected-ui, var(--cds-hover-ui));
  }
  .knowledge-group-toggle:focus-visible {
    outline: 2px solid var(--cds-focus);
    outline-offset: -2px;
  }
  .knowledge-group-toggle :global(svg) {
    flex: none;
    fill: currentColor;
  }
  .knowledge-group-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .knowledge-group-count {
    margin-left: auto;
    font-weight: 400;
    color: var(--cds-text-02);
    font-variant-numeric: tabular-nums;
  }
  tr[data-claim] {
    cursor: pointer;
  }
  tr[data-claim] td {
    padding: 8px 0;
    vertical-align: top;
    border-bottom: 1px solid var(--cds-ui-03);
  }
  tr[data-claim]:hover {
    background: var(--cds-hover-ui);
  }
  tr[data-claim].checked {
    background: var(--cds-selected-ui);
  }
  tr[data-claim][aria-selected='true'] {
    background: var(--cds-selected-ui);
    box-shadow: inset 3px 0 0 var(--cds-interactive-04);
  }
  tr[data-claim]:focus-visible {
    outline: 2px solid var(--cds-focus);
    outline-offset: -2px;
  }
  .knowledge-table .knowledge-col-check {
    width: 44px;
  }
  .knowledge-table .knowledge-col-type {
    width: 28px;
  }
  tr[data-claim] td.knowledge-col-check {
    padding-left: 16px;
  }
  tr[data-claim] td.knowledge-col-claim {
    padding-right: 16px;
  }
  .knowledge-check {
    width: 16px;
    height: 16px;
    margin: 2px 0 0;
    accent-color: var(--cds-interactive-04);
    cursor: pointer;
  }
  @media (pointer: coarse) {
    tr[data-claim] td {
      padding-block: 12px;
    }
  }
  /* Established and ruled out differ in shape (a check, a struck circle) as well as colour. */
  .knowledge-polarity {
    display: inline-flex;
    margin-top: 2px;
  }
  .knowledge-polarity :global(svg) {
    fill: var(--cds-support-02);
  }
  .knowledge-polarity.status-ruled_out :global(svg) {
    fill: var(--cds-support-01);
  }
  .knowledge-row-title {
    display: block;
    margin-bottom: 4px;
    font-size: 14px;
    line-height: 20px;
    overflow-wrap: anywhere;
  }
  tr[data-claim].ruled-out .knowledge-row-title {
    color: var(--cds-text-02);
  }
  .knowledge-row-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    min-width: 0;
    font-size: 12px;
    line-height: 16px;
    color: var(--cds-text-02);
  }
  .knowledge-row-validity {
    font-weight: 600;
  }
  .knowledge-row-recipe {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .knowledge-reader {
    min-width: 0;
    min-height: 0;
    overflow: auto;
    border-left: 1px solid var(--cds-ui-03);
    background: var(--cds-ui-01);
  }
  .knowledge-claim {
    --page-gutter: 24px;
    padding: 0 24px 24px;
  }
  .knowledge-claim-header {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin: 0 -24px;
    padding: 16px 16px 8px 24px;
    background: var(--cds-ui-01);
  }
  .knowledge-claim-header h2 {
    flex: 1;
    min-width: 0;
    font-size: 20px;
    line-height: 28px;
    font-weight: 400;
    overflow-wrap: anywhere;
  }
  .knowledge-claim-actions {
    display: flex;
    flex: none;
  }
  .knowledge-banner {
    display: flex;
    flex-wrap: wrap;
    gap: 4px 8px;
    margin-bottom: 12px;
    padding: 12px 16px;
    border-left: 3px solid var(--cds-support-03);
    background: var(--cds-ui-02, var(--cds-field-02));
    font-size: 14px;
    line-height: 20px;
  }
  .knowledge-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    margin-bottom: 12px;
    font-size: 12px;
    color: var(--cds-text-02);
  }
  .knowledge-meta :global(.bx--tag) {
    margin: 0;
  }
  .knowledge-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 16px;
    margin-bottom: 16px;
  }
  .knowledge-controls :global(.bx--form-item) {
    flex: none;
  }
  .knowledge-claim > :global(.bx--inline-notification) {
    max-width: none;
    margin: 0 0 16px;
  }
  .knowledge-links,
  .knowledge-facts {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    align-items: baseline;
    gap: 8px 16px;
    font-size: 14px;
  }
  .knowledge-links {
    margin-bottom: 16px;
  }
  .knowledge-links > div,
  .knowledge-facts > div {
    display: contents;
  }
  .knowledge-links dt,
  .knowledge-facts dt {
    color: var(--cds-text-02);
  }
  .knowledge-links dd,
  .knowledge-facts dd {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .knowledge-supersedes {
    display: grid;
    gap: 4px;
  }
  .knowledge-body {
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .knowledge-body :global(p),
  .knowledge-body :global(ul),
  .knowledge-body :global(table) {
    display: block;
    overflow-x: auto;
    max-width: 100%;
    border-collapse: collapse;
    font-variant-numeric: tabular-nums;
  }
  .knowledge-body :global(:is(th, td)) {
    padding: 4px 12px;
    border: 1px solid var(--cds-ui-03);
    text-align: left;
    white-space: nowrap;
  }
  .knowledge-body :global(th) {
    font-weight: 600;
    background: var(--cds-ui-01);
  }
  .knowledge-body :global(ol) {
    margin-bottom: 8px;
  }
  .knowledge-body :global(ul),
  .knowledge-body :global(ol) {
    padding-left: 20px;
    list-style: revert;
  }
  .knowledge-body :global(code) {
    font-family: 'IBM Plex Mono', monospace;
    font-size: 13px;
  }
  .knowledge-section {
    margin-top: 16px;
    padding-top: 16px;
    border-top: 1px solid var(--cds-ui-03);
  }
  .knowledge-section h3 {
    margin-bottom: 8px;
    font-size: 12px;
    font-weight: 600;
    color: var(--cds-text-02);
  }
  .knowledge-panels-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .knowledge-panels-head h3 {
    margin-bottom: 0;
  }
  .knowledge-panels > :global(.report-panels) {
    margin-bottom: 8px;
  }
  .knowledge-body :global(img) {
    max-width: 100%;
  }
  .knowledge-citations {
    display: grid;
    gap: 8px;
    padding-left: 20px;
    list-style: decimal;
    font-size: 14px;
  }
  .knowledge-citations li {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .knowledge-citation-head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .knowledge-citation-at {
    flex: none;
    color: var(--cds-text-02);
    font-variant-numeric: tabular-nums;
  }
  .knowledge-muted {
    display: block;
    font-size: 12px;
    color: var(--cds-text-02);
  }
  .knowledge-facts .knowledge-muted {
    display: inline;
  }
  .knowledge-edit-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: start;
    gap: 16px;
  }
  .knowledge-citation-editor {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .knowledge-citation-row {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) minmax(0, 2fr) auto;
    align-items: end;
    gap: 8px;
  }
  .knowledge-history {
    display: grid;
    grid-template-columns: minmax(160px, 1fr) minmax(0, 3fr);
    gap: 24px;
  }
  .knowledge-history ol {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 14px;
  }
  .knowledge-history :global([aria-current='true']) {
    font-weight: 600;
  }
  .knowledge-history-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .knowledge-history-header h3 {
    font-size: 16px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  @media (max-width: 1055px) {
    /* The reading pane takes the page; closing it returns to the list. */
    .knowledge-page.reading .knowledge-layout {
      grid-template-columns: minmax(0, 1fr);
    }
    .knowledge-page.reading .knowledge-list {
      display: none;
    }
    .knowledge-reader {
      border-left: 0;
    }
  }
  @media (max-width: 671px) {
    .knowledge-edit-row,
    .knowledge-history {
      grid-template-columns: minmax(0, 1fr);
    }
    .knowledge-citation-row {
      grid-template-columns: minmax(0, 1fr) auto;
    }
    .knowledge-claim {
      --page-gutter: 16px;
      padding: 0 16px 24px;
    }
    .knowledge-claim-header {
      margin: 0 -16px;
      padding-left: 16px;
    }
  }
</style>
