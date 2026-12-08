<script lang="ts">
  // Adds or edits one panel of a study or claim report (docs/guides/ledger.md): the workspace's
  // panel editor, plus the runs the panel draws (none checked draws the report's default runs),
  // its width and a caption.
  import {
    Checkbox,
    InlineNotification,
    RadioButton,
    RadioButtonGroup,
    TextArea,
  } from 'carbon-components-svelte';
  import { untrack } from 'svelte';
  import PanelEditor from './PanelEditor.svelte';
  import { api, apiMessage } from './api';
  import { t, type Message } from './i18n';
  import { runColors, swatch } from './run-name';
  import {
    reportRunLimit,
    storable,
    uniquePanelId,
    type ReportPanel,
    type ReportSettings,
  } from './report-panels';
  import type { Panel, Plugin, Run } from './types';

  let {
    open = $bindable(false),
    panel,
    taken = [],
    candidates,
    defaultRuns,
    allRuns,
    plugins,
    dark,
    colors,
    settings = null,
    onsave,
  }: {
    open: boolean;
    /** The panel to edit, or null to add one. */
    panel: ReportPanel | null;
    /** The report's panel IDs; a new panel gets one none of them uses. */
    taken?: string[];
    /** The runs the Runs field offers: a study's arms and baseline, a claim's cited runs. */
    candidates: Run[];
    /** The runs a panel with no runs of its own draws. */
    defaultRuns: Run[];
    allRuns: Map<string, Run>;
    plugins: Plugin[];
    dark: boolean;
    colors: Record<string, string>;
    /** A new panel's X axis is the progress key. */
    settings?: ReportSettings;
    onsave: (panel: ReportPanel) => Promise<void>;
  } = $props();

  // The panel PanelEditor edits; a new one is a line chart over the progress key.
  let base = $state<ReportPanel>({ id: '', plugin: 'line', metric: '' }),
    runs = $state<string[]>([]),
    width = $state<'half' | 'full'>('half'),
    caption = $state(''),
    initial = '',
    wasOpen = false,
    error = $state<Message>('');
  $effect.pre(() => {
    if (open && !wasOpen) {
      base = panel
        ? storable($state.snapshot(panel) as ReportPanel)
        : {
            id: '',
            plugin: 'line',
            metric: '',
            settings: {
              ...(settings?.progressKey ? { xAxis: settings.progressKey } : {}),
              legendPosition: 'bottom',
            },
          };
      runs = [...(panel?.runs ?? [])];
      width = panel?.width ?? 'half';
      caption = panel?.caption ?? '';
      initial = JSON.stringify([runs, width, caption]);
    }
    wasOpen = open;
  });
  // Candidates first, then runs the panel names that are no longer candidates.
  let choices = $derived.by(() => {
    const listed = new Map(candidates.map((run) => [run.id, run.display_name]));
    for (const id of panel?.runs ?? [])
      if (!listed.has(id)) listed.set(id, allRuns.get(id)?.display_name ?? id);
    return [...listed].map(([id, name]) => ({ id, name }));
  });
  let drawn = $derived(
    runs.length
      ? runs.map((id) => allRuns.get(id)).filter((run): run is Run => !!run)
      : defaultRuns,
  );

  // The metrics the drawn and offered runs logged, as the workspace editor reads them.
  type Catalog = {
    metrics: string[];
    kinds: Record<string, string[]>;
    definitions: Record<string, { hidden: boolean; stepMetric?: string }>;
  };
  let catalog = $state.raw<Catalog>({ metrics: [], kinds: {}, definitions: {} }),
    loading = $state(false),
    request = 0;
  // Live runs are rebuilt on every update; only a change in what they logged refetches.
  let signature = $derived(
    JSON.stringify(
      [...new Map([...drawn, ...candidates].map((run) => [run.id, run])).values()]
        .slice(0, 1000)
        .map((run) => [run.id, run.revision, run.metric_count, run.metric_revision]),
    ),
  );
  $effect(() => {
    if (!open) return;
    const ids = (JSON.parse(signature) as [string][]).map(([id]) => id),
      current = ++request;
    // A shown catalog stays while a newer one loads, so open pickers keep their place.
    if (!untrack(() => catalog.metrics.length)) loading = true;
    api('/api/metrics', { runs: ids }).then(
      (result: Catalog) => {
        if (current !== request) return;
        const next = { ...result, definitions: result.definitions || {} };
        if (JSON.stringify(next) !== JSON.stringify(untrack(() => catalog))) catalog = next;
        loading = false;
      },
      (reason) => {
        if (current !== request) return;
        loading = false;
        error = apiMessage(reason);
      },
    );
  });

  function toggle(id: string, on: boolean) {
    runs = on ? [...runs, id] : runs.filter((run) => run !== id);
  }
  async function save(saved: Panel) {
    const { section: _, runs: __, width: ___, caption: ____, ...rest } = saved as ReportPanel & {
      section?: string;
    };
    const next: ReportPanel = {
      ...rest,
      id: rest.id || uniquePanelId(rest.title || rest.metric || 'panel', taken),
      ...(runs.length ? { runs: runs.slice(0, reportRunLimit) } : {}),
      ...(width === 'full' ? { width } : {}),
      ...(caption.trim() ? { caption: caption.trim() } : {}),
    };
    error = '';
    try {
      await onsave(next);
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
</script>

{#snippet reportFields()}<fieldset class="report-editor-runs">
    <legend class="bx--label">{$t('report.editor.runs')}</legend>
    <p class="report-editor-help">
      {runs.length
        ? $t('report.editor.runsChosen', { count: runs.length })
        : $t('report.editor.runsDefault', { count: defaultRuns.length })}
    </p>
    {#if choices.length}<div class="report-editor-run-list">
        {#each choices as choice (choice.id)}<div class="report-editor-run">
            <span
              class="run-label-swatch"
              style:background={swatch(choice.id, $runColors)}
              aria-hidden="true"
            ></span><Checkbox
              labelText={choice.name}
              title={choice.name}
              checked={runs.includes(choice.id)}
              disabled={!runs.includes(choice.id) && runs.length >= reportRunLimit}
              on:change={(event) => toggle(choice.id, (event.target as HTMLInputElement).checked)}
            />
          </div>{/each}
      </div>{/if}
  </fieldset>
  <RadioButtonGroup
    legendText={$t('report.editor.width')}
    name="report-panel-width"
    selected={width}
    on:change={(event) => (width = event.detail as 'half' | 'full')}
    ><RadioButton value="half" labelText={$t('report.editor.half')} /><RadioButton
      value="full"
      labelText={$t('report.editor.full')}
    /></RadioButtonGroup
  >
  <TextArea
    labelText={$t('report.editor.caption')}
    helperText={$t('report.editor.captionHelp')}
    rows={2}
    maxCount={1000}
    bind:value={caption}
  />{/snippet}

<PanelEditor
  bind:open
  panel={base}
  metrics={catalog.metrics}
  metricKinds={catalog.kinds}
  metricDefinitions={catalog.definitions}
  metricsLoading={loading}
  runs={drawn}
  {dark}
  {colors}
  {plugins}
  onSave={(saved) => void save(saved)}
  extraFields={reportFields}
  extraChanged={() => JSON.stringify([runs, width, caption]) !== initial}
/>
{#if error}<div class="report-editor-error">
    <InlineNotification
      kind="error"
      title={$t('report.errors.saveFailed')}
      subtitle={$t(error)}
      closeButtonDescription={$t('common.notification.close')}
      on:close={() => (error = '')}
    />
  </div>{/if}

<style>
  .report-editor-runs {
    display: grid;
    gap: 4px;
    min-width: 0;
  }
  .report-editor-help {
    color: var(--cds-text-secondary);
    font-size: 0.75rem;
  }
  .report-editor-run-list {
    max-height: 200px;
    overflow: auto;
  }
  .report-editor-run {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .report-editor-run :global(.bx--checkbox-wrapper) {
    min-width: 0;
  }
  .report-editor-run :global(.bx--checkbox-label-text) {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .run-label-swatch {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 50%;
  }
  .report-editor-error {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 9500;
    max-width: calc(100vw - 32px);
  }
</style>
