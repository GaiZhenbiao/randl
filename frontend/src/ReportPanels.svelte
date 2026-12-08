<script lang="ts" module>
  export {
    defaultClaimPanels,
    defaultStudyPanels,
    type ReportPanel,
    type ReportSettings,
  } from './report-panels';
</script>

<script lang="ts">
  // The panels of one study or claim report (docs/guides/ledger.md): a grid of half and full
  // width panels, or one row of panels embedded in the report's text. Each draws its own runs,
  // else the report's default runs; hovering a run highlights it in every panel (hover.ts).
  import { InlineNotification } from 'carbon-components-svelte';
  import MarkdownIt from 'markdown-it';
  import PanelCard from './Panel.svelte';
  import { apiMessage } from './api';
  import { t, type Message } from './i18n';
  import { resolvePlotSettings } from './plot-settings';
  import { linkify, type RefIndex } from './report-markdown';
  import { uniquePanelId, type ReportPanel, type ReportSettings } from './report-panels';
  import type { Plugin, Run } from './types';

  let {
    panels,
    ids,
    layout,
    defaultRuns,
    allRuns,
    plugins,
    dark,
    colors,
    settings: _settings = null,
    editable,
    onsave,
    onremove,
    removable = true,
    onedit,
    refs,
  }: {
    panels: ReportPanel[];
    /** Renders only these panels, in this order. */
    ids?: string[];
    /** A grid of half and full width panels, or one row (an embed in the report's text). */
    layout: 'grid' | 'row';
    /** The runs a panel with no `runs` of its own draws. */
    defaultRuns: Run[];
    /** Every run of the project by full ID, for panels that name their runs. */
    allRuns: Map<string, Run>;
    plugins: Plugin[];
    dark: boolean;
    colors: Record<string, string>;
    /** The project's lineage settings; the editor takes its progress key as the X axis. */
    settings?: ReportSettings;
    editable: boolean;
    /** Inserts or replaces a panel by ID; `position` (0-based, in `panels`) moves it. */
    onsave: (panel: ReportPanel, position?: number) => Promise<void>;
    onremove: (id: string) => Promise<void>;
    /** Whether the panel menus offer Delete. */
    removable?: boolean;
    onedit: (panel: ReportPanel) => void;
    /** Links references in captions to runs, claims and studies (report-markdown.ts). */
    refs?: () => RefIndex;
  } = $props();

  const captions = new MarkdownIt({ html: false, linkify: true, breaks: false });
  // Read through `refs` at each render, so the captions follow the page's index.
  linkify(captions, () => refs?.() ?? { runs: new Map(), claims: new Set(), studies: new Set() });

  let width = $state(0),
    error = $state<Message>('');
  const byId = $derived(new Map(panels.map((panel) => [panel.id, panel])));
  /**
   * The panels shown, or the ID of an embedded panel the report does not have; an ID or a panel
   * listed twice shows once, so no two items share a key.
   */
  let shown = $derived(
    ids ? [...new Set(ids)].map((id) => byId.get(id) ?? id) : [...byId.values()],
  );
  let present = $derived(shown.filter((item): item is ReportPanel => typeof item !== 'string'));
  // Two columns from a width that fits two readable charts; a row fits as many as it holds.
  const gap = 16,
    minimum = 300;
  let columns = $derived(
    layout === 'grid'
      ? width >= 2 * minimum + gap
        ? 2
        : 1
      : Math.max(1, Math.min(shown.length, Math.floor((width + gap) / (minimum + gap)))),
  );

  const runsOf = (panel: ReportPanel) =>
    panel.runs?.length
      ? panel.runs.map((id) => allRuns.get(id)).filter((run): run is Run => !!run)
      : defaultRuns;
  const pluginOf = (panel: ReportPanel) => plugins.find((plugin) => plugin.id === panel.plugin);
  // The panel's settings over its plugin's defaults, as the workspace renders panels.
  const rendered = (panel: ReportPanel) => ({
    ...panel,
    settings: resolvePlotSettings(
      [{ scope: 'panel', settings: panel.settings }],
      plugins.filter((plugin) => plugin.id === panel.plugin),
      pluginOf(panel)?.settings.defaults,
    ).settings,
  });

  async function attempt(action: () => Promise<void>) {
    error = '';
    try {
      await action();
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  /** Moves a grid panel past `direction` of its shown neighbours, to that neighbour's place. */
  function move(panel: ReportPanel, direction: number) {
    const at = present.indexOf(panel),
      target = present[Math.max(0, Math.min(present.length - 1, at + direction))];
    if (!target || target === panel) return;
    void attempt(() => onsave(panel, panels.indexOf(target)));
  }
  function duplicate(panel: ReportPanel) {
    const copy: ReportPanel = {
      ...$state.snapshot(panel),
      id: uniquePanelId(panel.id, panels.map((item) => item.id)),
      title: $t('panel.copyName', { name: panel.title || panel.metric }),
    };
    void attempt(() => onsave(copy, panels.indexOf(panel) + 1));
  }
</script>

{#if error}<InlineNotification
    lowContrast
    kind="error"
    title={$t('report.errors.saveFailed')}
    subtitle={$t(error)}
    closeButtonDescription={$t('common.notification.close')}
    on:close={() => (error = '')}
  />{/if}
{#if shown.length}<div
    class="report-panels {layout}"
    class:locked={!editable}
    bind:clientWidth={width}
    style:grid-template-columns={'repeat(' + columns + ', minmax(0, 1fr))'}
  >
    {#each shown as item, index (typeof item === 'string' ? '\0' + item + index : item.id)}
      {#if typeof item === 'string'}<p class="report-panel-missing">
          {$t('report.panel.missing', { id: item })}
        </p>
      {:else}{@const position = present.indexOf(item)}<figure
          class="report-panel"
          class:full={layout === 'grid' && item.width === 'full'}
          data-report-panel={item.id}
        >
          <PanelCard
            panel={rendered(item)}
            height={layout === 'grid' && item.width === 'full' ? 320 : 260}
            emptySelectionText={'report.panel.noRuns'}
            runs={runsOf(item)}
            {dark}
            {colors}
            plugin={pluginOf(item)}
            columns={layout === 'grid' ? columns : 1}
            position={layout === 'grid' ? position : 0}
            count={layout === 'grid' ? present.length : 1}
            onedit={() => editable && onedit(item)}
            onremove={() => editable && void attempt(() => onremove(item.id))}
            {removable}
            onduplicate={() => editable && duplicate(item)}
            onmove={(direction) => editable && layout === 'grid' && move(item, direction)}
            onsettings={editable
              ? (changed) =>
                  void attempt(() => onsave({ ...item, settings: { ...item.settings, ...changed } }))
              : undefined}
          />
          <!-- markdown-it escapes raw HTML (html: false), so its output is safe to insert. -->
          {#if item.caption}<figcaption class="report-caption">
              {@html captions.renderInline(item.caption)}
            </figcaption>{/if}
        </figure>{/if}
    {/each}
  </div>{/if}

<style>
  .report-panels {
    display: grid;
    gap: 16px;
    min-width: 0;
  }
  .report-panels.row {
    margin: 16px 0;
  }
  .report-panel {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    margin: 0;
  }
  .report-panel.full {
    grid-column: 1 / -1;
  }
  /* Moving is by the panel menu; the pointer drag of the workspace does not apply here. */
  .report-panels :global(.panel-drag-handle) {
    display: none;
  }
  /* Read-only reports keep full screen, but not the settings or the panel menu. */
  .report-panels.locked :global(.chart-settings),
  .report-panels.locked :global(.chart-tools > .bx--overflow-menu) {
    display: none;
  }
  .report-caption {
    color: var(--cds-text-secondary);
    font-size: 0.875rem;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .report-panel-missing {
    padding: 12px;
    border: 1px dashed var(--cds-border-subtle);
    color: var(--cds-text-secondary);
    font-size: 0.875rem;
  }
</style>
