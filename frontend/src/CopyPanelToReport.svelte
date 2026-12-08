<script lang="ts">
  // Copies a workspace panel into a study's or a claim's report (docs/guides/workspace.md): the
  // settings it inherits from the workspace and its section fold into its own, so it looks the
  // same there; it may keep the runs shown now, else it draws the report's default runs.
  import { onMount } from 'svelte';
  import {
    Checkbox,
    InlineNotification,
    Modal,
    RadioButton,
    RadioButtonGroup,
    Search,
    Tag,
  } from 'carbon-components-svelte';
  import { apiMessage, tool } from './api';
  import { t, type Message, type MessageKey } from './i18n';
  import type { SettingsLayer } from './plot-settings';
  import { reportPanelOf, reportRunLimit, type ReportPanel } from './report-panels';
  import { pageURL } from './routes';
  import type { Panel, Plugin, Run } from './types';

  let {
    panel,
    project,
    inherited,
    runs,
    plugins,
    onclose,
  }: {
    panel: Panel;
    project: string;
    /** The workspace and section settings the panel renders with, outermost first. */
    inherited: SettingsLayer[];
    /** The runs the panel draws now. */
    runs: Run[];
    plugins: Plugin[];
    onclose: () => void;
  } = $props();

  type Kind = 'study' | 'claim';
  type Target = { id: string; title: string; note: MessageKey | '' };
  const notes: Record<string, MessageKey> = {
    active: 'studies.status.active',
    backlog: 'studies.status.backlog',
    concluded: 'studies.status.concluded',
    parked: 'studies.status.parked',
    historical: 'knowledge.validity.historical',
    superseded: 'knowledge.validity.superseded',
  };
  let kind = $state<Kind>('study'),
    search = $state(''),
    chosen = $state(''),
    includeRuns = $state(false),
    targets = $state<Record<Kind, Target[] | null>>({ study: null, claim: null }),
    loadError = $state<Message>(''),
    error = $state<Message>(''),
    saving = $state(false),
    done = $state<{ kind: Kind; id: string; title: string } | null>(null);

  async function load(which: Kind) {
    if (targets[which]) return;
    try {
      const list =
        which === 'study'
          ? (await tool('studies_list', { project })).studies.map(
              (study: { id: string; title: string; status: string }) => ({
                id: study.id,
                title: study.title || study.id,
                note: notes[study.status] ?? '',
              }),
            )
          : (await tool('knowledge_list', { project })).claims.map(
              (claim: { id: string; title: string; validity: string }) => ({
                id: claim.id,
                title: claim.title || claim.id,
                note: notes[claim.validity] ?? '',
              }),
            );
      targets = { ...targets, [which]: list };
      loadError = '';
    } catch (reason) {
      loadError = apiMessage(reason);
    }
  }
  onMount(() => void load('study'));
  $effect(() => void load(kind));

  const shownLimit = 100;
  let matching = $derived.by(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (targets[kind] ?? []).filter((target) => {
      const text = (target.id + '\n' + target.title).toLowerCase();
      return words.every((word) => text.includes(word));
    });
  });
  let listed = $derived(matching.slice(0, shownLimit));
  let target = $derived((targets[kind] ?? []).find((item) => item.id === chosen));
  let shownRuns = $derived(runs.slice(0, reportRunLimit));

  async function copy() {
    if (!target || saving) return;
    saving = true;
    error = '';
    try {
      const record =
        kind === 'study'
          ? (await tool('study_get', { project, id: target.id })).study
          : (await tool('claim_get', { project, id: target.id })).claim;
      const taken = ((record?.panels ?? []) as ReportPanel[]).map((item) => item.id);
      const copied = reportPanelOf(
        $state.snapshot(panel) as Panel,
        $state.snapshot(inherited) as SettingsLayer[],
        plugins,
        taken,
        includeRuns ? shownRuns.map((run) => run.id) : undefined,
      );
      await tool(kind === 'study' ? 'study_panel_save' : 'claim_panel_save', {
        project,
        id: target.id,
        panel: copied,
      });
      done = { kind, id: target.id, title: target.title };
    } catch (reason) {
      error = apiMessage(reason);
    } finally {
      saving = false;
    }
  }
  const targetURL = (which: Kind, id: string) =>
    pageURL(project, which === 'study' ? 'studies' : 'knowledge') +
    (which === 'study' ? '?study=' : '?claim=') +
    encodeURIComponent(id);
</script>

<Modal
  open
  size="sm"
  hasScrollingContent
  iconDescription={$t('common.action.close')}
  modalHeading={$t('report.copy.title', { name: panel.title || panel.metric })}
  primaryButtonText={done
    ? $t('common.action.close')
    : saving
      ? $t('common.status.saving')
      : $t('report.copy.submit')}
  primaryButtonDisabled={!done && (!target || saving)}
  secondaryButtonText={done ? undefined : $t('common.action.cancel')}
  on:click:button--secondary={onclose}
  on:close={onclose}
  on:submit={() => (done ? onclose() : void copy())}
>
  <div class="form-stack copy-report">
    {#if done}<InlineNotification
        lowContrast
        hideCloseButton
        kind="success"
        title={$t('report.copy.done', { title: done.title })}
        ><a slot="actions" class="bx--link" href={targetURL(done.kind, done.id)}
          >{$t('report.copy.open')}</a
        ></InlineNotification
      >
    {:else}
      <RadioButtonGroup
        legendText={$t('report.copy.target')}
        name="copy-report-kind"
        selected={kind}
        on:change={(event) => {
          kind = event.detail as Kind;
          chosen = '';
        }}
        ><RadioButton value="study" labelText={$t('report.copy.study')} /><RadioButton
          value="claim"
          labelText={$t('report.copy.claim')}
        /></RadioButtonGroup
      >
      <Search
        size="sm"
        labelText={$t(kind === 'study' ? 'report.copy.searchStudies' : 'report.copy.searchClaims')}
        placeholder={$t(
          kind === 'study' ? 'report.copy.searchStudies' : 'report.copy.searchClaims',
        )}
        closeButtonLabelText={$t('common.search.clear')}
        bind:value={search}
      />
      {#if loadError}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('report.copy.loadFailed')}
          subtitle={$t(loadError)}
        />
      {:else if targets[kind] === null}<p class="copy-report-muted">
          {$t('common.status.loading')}
        </p>
      {:else if !targets[kind]!.length}<p class="copy-report-muted">
          {$t(kind === 'study' ? 'report.copy.noStudies' : 'report.copy.noClaims')}
        </p>
      {:else if !matching.length}<p class="copy-report-muted">{$t('report.copy.noMatches')}</p>
      {:else}<div
          class="copy-report-list"
          role="radiogroup"
          aria-label={$t(kind === 'study' ? 'report.copy.study' : 'report.copy.claim')}
        >
          {#each listed as item (item.id)}<label class="copy-report-option">
              <input
                type="radio"
                name="copy-report-target"
                value={item.id}
                checked={chosen === item.id}
                onchange={() => (chosen = item.id)}
              />
              <span class="copy-report-text"
                ><span class="copy-report-title">{item.title}</span><span
                  class="copy-report-id">{item.id}</span
                ></span
              >{#if item.note}<Tag size="sm" type="gray">{$t(item.note)}</Tag>{/if}
            </label>{/each}
        </div>
        {#if matching.length > listed.length}<p class="copy-report-muted">
            {$t('report.copy.more', { count: matching.length - listed.length })}
          </p>{/if}{/if}
      <Checkbox
        labelText={$t('report.copy.includeRuns', { count: shownRuns.length })}
        helperText={$t('report.copy.includeRunsHelp')}
        disabled={!shownRuns.length}
        bind:checked={includeRuns}
      />
      {#if error}<InlineNotification
          lowContrast
          hideCloseButton
          kind="error"
          title={$t('report.copy.failed')}
          subtitle={$t(error)}
        />{/if}
    {/if}
  </div>
</Modal>

<style>
  .copy-report-list {
    display: grid;
    max-height: 280px;
    overflow: auto;
    border: 1px solid var(--cds-border-subtle);
  }
  .copy-report-option {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    padding: 8px 12px;
    cursor: pointer;
    border-bottom: 1px solid var(--cds-border-subtle);
  }
  .copy-report-option:last-child {
    border-bottom: 0;
  }
  .copy-report-option:hover,
  .copy-report-option:has(input:checked) {
    background: var(--cds-layer-hover, var(--cds-hover-ui));
  }
  .copy-report-option input {
    flex: none;
    accent-color: var(--cds-interactive-04, var(--cds-interactive));
  }
  .copy-report-text {
    display: grid;
    flex: 1 1 auto;
    min-width: 0;
  }
  .copy-report-title,
  .copy-report-id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .copy-report-id {
    color: var(--cds-text-secondary);
    font-size: 0.75rem;
  }
  .copy-report-muted {
    color: var(--cds-text-secondary);
    font-size: 0.875rem;
  }
</style>
