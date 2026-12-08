<script lang="ts">
  import { type Snippet,onMount } from 'svelte';
  import {
    Tabs,
    Tab,
    TabContent,
    Search,
    Button,
    DataTable,
    TextInput,
    TextArea,
    Checkbox,
    Tag,
    InlineNotification,
    Select,
    SelectItem,
  } from 'carbon-components-svelte';
  import Copy from 'carbon-icons-svelte/lib/Copy.svelte';
  import Download from 'carbon-icons-svelte/lib/Download.svelte';
  import Checkmark from 'carbon-icons-svelte/lib/Checkmark.svelte';
  import CollapseAll from 'carbon-icons-svelte/lib/CollapseAll.svelte';
  import ExpandAll from 'carbon-icons-svelte/lib/ExpandAll.svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import FieldTree from './FieldTree.svelte';
  import { api, apiMessage } from './api';
  import { t, locale, number, date, duration, type Message, type MessageKey } from './i18n';
  import { statusLabel, artifactURL, interceptLink } from './ui';
  import {loggedCommand} from './run-format';
  import {
    fieldAt,
    fieldRows,
    fieldTree,
    sectionPaths,
    type FieldNode,
    type FieldPins,
  } from './field-tree';
  import JsonValue from './JsonValue.svelte';
  import RunLedger from './RunLedger.svelte';
  import type { Run } from './types';
  let {
    run,
    children,
    onArtifact,
    onClaim,
    onStudy,
    activeTab = 'metrics',
    onTab,
    metricsActions,
    configPins = [],
    onConfigPins,
  }: {
    run: Run;
    children: Snippet;
    metricsActions?: Snippet;
    onArtifact: (id: string) => void;
    /** Opens a claim that cites this run. */
    onClaim: (id: string) => void;
    /** Opens a study this run belongs to. */
    onStudy: (id: string) => void;
    activeTab?: string;
    onTab: (tab: string) => void;
    /** The workspace view's pinned config paths, shown first on every run's Config tab. */
    configPins?: string[];
    /** Saves the workspace's pinned config paths; without it the Config tab offers no pins. */
    onConfigPins?: (pins: string[]) => void;
  } = $props();
  const tabLabels: Record<string, MessageKey> = {
    metrics: 'runPage.tabs.metrics',
    overview: 'runPage.tabs.overview',
    config: 'runPage.tabs.config',
    logs: 'runPage.tabs.logs',
    files: 'runPage.tabs.files',
    artifacts: 'runPage.tabs.artifacts',
  };
  const tabs = Object.keys(tabLabels);
  let tab = $derived(Math.max(0, tabs.indexOf(activeTab)));
  let record = $state<any>(null);
  let now = $state(Date.now() / 1000),
    runtimeObserved = $state(Date.now() / 1000),
    alerts = $state<any[]>([]),
    copied = $state(''),
    copyError = $state<Message>('');
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onMount(() => {
    const timer = setInterval(() => {
      if (run.state === 'running' && run.snapshot_at == null) now = Date.now() / 1000;
    }, 1000);
    return () => {
      clearInterval(timer);
      clearTimeout(copyTimer);
    };
  });
  let environment = $derived(JSON.parse(record?.metadata || '{}'));
  let command = $derived(loggedCommand(environment));
  async function copy(value: string, kind: string) {
    copyError = '';
    try {
      await navigator.clipboard.writeText(value);
      copied = kind;
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = ''), 2000);
    } catch {
      copyError = 'common.clipboard.failed';
    }
  }
  let files = $state<any[]>([]),
    logs = $state<any[]>([]),
    relations = $state<any>({ inputs: [], outputs: [] });
  let configSearch = $state(''),
    logSearch = $state(''),
    systemFields = $state(false),
    error = $state<Message>(''),
    editing = $state(false),
    name = $state(''),
    notes = $state(''),
    tags = $state(''),
    previousRunId = '';
  let shownLogs = $derived(
    logs.filter((line) =>
      line.content.toLocaleLowerCase($locale).includes(logSearch.toLocaleLowerCase($locale)),
    ),
  );
  $effect(() => {
    if (run.id !== previousRunId) {
      previousRunId = run.id;
      record = null;
      editing = false;copied='';copyError='';clearTimeout(copyTimer);
    }
  });
  $effect(() => {
    run.id;
    run.revision;
    tab;
    const timer = setTimeout(() => void refresh(), 100);
    return () => clearTimeout(timer);
  });
  async function refresh() {
    const id = run.id;
    try {
      if (tab <= 2) {
        const info = await api('/api/run?id=' + encodeURIComponent(id));
        if (run.id !== id) return;
        record = info.run;alerts=info.alerts||[];runtimeObserved=Date.now()/1000;
        if (!editing) {
          name = record.display_name;
          notes = record.notes;
          tags = JSON.parse(record.tags).join(', ');
        }
      } else if (tab === 3) {
        const result = await api('/api/run-logs?run=' + encodeURIComponent(id));
        if (run.id === id) logs = result.lines;
      } else if (tab === 4) {
        const result = await api('/api/run-files?run=' + encodeURIComponent(id));
        if (run.id === id) files = result.files;
      } else {
        const result = await api('/api/run-artifacts?run=' + encodeURIComponent(id));
        if (run.id === id) relations = result;
      }
      error = '';
    } catch (e) {
      error = apiMessage(e);
    }
  }
  // Open config sections by group and path; they stay open across runs and live refreshes.
  const expanded = { pinned: new SvelteSet<string>(), fields: new SvelteSet<string>() };
  let roots = $derived(
    fieldTree(JSON.parse(record?.config || '{}'), { system: systemFields, wrapped: true }),
  );
  let shown = $derived(
    fieldRows(roots, {
      query: configSearch,
      pins: configPins,
      system: systemFields,
      locale: $locale,
      open: (group, path) => expanded[group].has(path),
    }),
  );
  let sections = $derived(roots.some((node) => node.kind === 'section'));
  function toggleSection(group: 'pinned' | 'fields', path: string) {
    if (expanded[group].has(path)) expanded[group].delete(path);
    else expanded[group].add(path);
  }
  function expandAll() {
    for (const path of sectionPaths(roots)) expanded.fields.add(path);
    const pinned = configPins
      .map((path) => fieldAt(roots, path))
      .filter((node): node is FieldNode => !!node);
    for (const path of sectionPaths(pinned)) expanded.pinned.add(path);
  }
  function collapseAll() {
    expanded.fields.clear();
    expanded.pinned.clear();
  }
  /** The config shown, unwrapped from W&B's layout, with system fields as toggled. */
  const configJSON = () =>
    JSON.stringify(Object.fromEntries(roots.map((node) => [node.path, node.value])), null, 2);
  // The view schema keeps at most 200 pins. Without a save callback nothing is pinnable.
  let pinning = $derived<FieldPins | undefined>(
    onConfigPins && {
      pins: configPins,
      limit: 200,
      toggle: (path) =>
        onConfigPins(
          configPins.includes(path) ? configPins.filter((pin) => pin !== path) : [...configPins, path],
        ),
    },
  );
  async function update() {
    try {
      await api(
        '/api/run',
        {
          id: run.id,
          displayName: name.trim(),
          notes,
          tags: [
            ...new Set(
              tags
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean),
            ),
          ],
        },
        'PATCH',
      );
      editing = false;
      await refresh();
    } catch (e) {
      error = apiMessage(e);
    }
  }
</script>

<!-- The Metrics tab is the run's charts at full width; the other tabs are content pages. -->
{#if run.snapshot_at != null}<p class="snapshot-note" class:content-frame={activeTab !== 'metrics'}>
    {$t('runs.snapshot.notice')}
  </p>{/if}
{#if error}<p role="alert" class="error-copy" class:content-frame={activeTab !== 'metrics'}>
    {$t(error)}
  </p>{/if}
<div class="run-tabs" class:content-frame={activeTab !== 'metrics'}>
  <div class="run-tab-picker">
    <Select
      labelText={$t('runPage.tabs.label')}
      hideLabel
      selected={activeTab}
      on:change={(event) => onTab((event.target as HTMLSelectElement).value)}
      >{#each tabs as tab}<SelectItem value={tab} text={$t(tabLabels[tab])} />{/each}</Select
    >
  </div>
  <Tabs
    selected={tab}
    on:change={(event) => {
      const next = tabs[event.detail];
      if (next !== activeTab) onTab(next);
    }}
    autoWidth
  >
    <Tab label={$t('runPage.tabs.metrics')} /><Tab label={$t('runPage.tabs.overview')} /><Tab label={$t('runPage.tabs.config')} /><Tab
      label={$t('runPage.tabs.logs')}
    /><Tab label={$t('runPage.tabs.files')} /><Tab label={$t('runPage.tabs.artifacts')} />
    <svelte:fragment slot="content">
      <!-- The active tab's search and actions share the tab row, after the tabs in focus order. -->
      <div class="run-tab-actions">
        {#if activeTab === 'metrics'}{@render metricsActions?.()}{:else if activeTab === 'config'}<Search
            closeButtonLabelText={$t('common.search.clear')}
            labelText={$t('runPage.fields.searchConfig')}
            placeholder={$t('runPage.fields.searchConfig')}
            size="sm"
            bind:value={configSearch}
          /><Checkbox
            labelText={$t('runPage.fields.showSystem')}
            checked={systemFields}
            on:change={(event) => (systemFields = (event.target as HTMLInputElement).checked)}
          /><span class="field-tree-actions"
            >{#if sections}<Button
              kind="ghost"
              size="small"
              icon={ExpandAll}
              hideTooltip
              iconDescription={$t('runPage.fields.expandAll')}
              title={$t('runPage.fields.expandAll')}
              on:click={expandAll}
            /><Button
              kind="ghost"
              size="small"
              icon={CollapseAll}
              hideTooltip
              iconDescription={$t('runPage.fields.collapseAll')}
              title={$t('runPage.fields.collapseAll')}
              on:click={collapseAll}
            />{/if}<Button
              kind="ghost"
              size="small"
              icon={copied === 'config' ? Checkmark : Copy}
              hideTooltip
              iconDescription={$t('runPage.fields.copyJson')}
              title={$t('runPage.fields.copyJson')}
              on:click={() => copy(configJSON(), 'config')}
            /><span role="status" class="bx--visually-hidden"
              >{copied === 'config' ? $t('runPage.fields.jsonCopied') : ''}</span
            ></span
          >{:else if activeTab === 'logs'}<Search
            closeButtonLabelText={$t('common.search.clear')}
            labelText={$t('runPage.logs.search')}
            placeholder={$t('runPage.logs.search')}
            bind:value={logSearch}
            size="sm"
          />{#if logs.length}<Button
              kind="tertiary"
              size="small"
              icon={Download}
              href={'/api/run-export?run=' + encodeURIComponent(run.id) + '&file=output.log'}
              >{$t('runPage.logs.download')}</Button
            >{/if}{/if}
      </div>
      <TabContent flush unmountOnHide>{@render children()}</TabContent>
      <TabContent
        ><div class="run-overview content-inset">
          <dl>
            <dt>{$t('runPage.overview.project')}</dt>
            <dd>{run.entity}/{run.project}</dd>
            <dt>{$t('runs.fields.name')}</dt>
            <dd>{run.name}</dd>
            <dt>{$t('runs.fields.state')}</dt>
            <dd><span class="run-state-label"><span class="run-state" data-state={run.state} aria-hidden="true"></span>{statusLabel(run.state, $t)}</span></dd>
            {#if run.state === 'killed' && run.state_reason}<dt>{$t('runs.stopped.reason')}</dt><dd>{run.state_reason}{#if run.state_by || run.state_at}<span class="lineage-muted"> · {[run.state_by, run.state_at ? $date(run.state_at) : ''].filter(Boolean).join(' · ')}</span>{/if}</dd>{/if}
            {#if run.snapshot_at != null}<dt>{$t('runs.snapshot.captured')}</dt><dd>{$date(run.snapshot_at)}</dd>
            {#if run.snapshot_source}<dt>{$t('runs.snapshot.source')}</dt><dd>{run.snapshot_source}</dd>{/if}{/if}
            <dt>{$t('runs.fields.started')}</dt>
            <dd>{$date(run.started||run.created)}</dd>
            {#if record?.runtime!==null&&record?.runtime!==undefined}<dt>{$t('runPage.overview.runtime')}</dt><dd>{$duration(record.runtime+(record.state==='running'&&record.snapshot_at==null?Math.max(0,now-runtimeObserved):0))}</dd>{/if}
            {#if record?.exit_code!==null&&record?.exit_code!==undefined&&['failed','crashed','killed'].includes(record.state)}<dt>{$t('runs.fields.exitCode')}</dt><dd>{record.exit_code}</dd>{/if}
            <dt>{$t('runPage.overview.path')}</dt><dd class="copy-value"><code>{run.id}</code><Button kind="ghost" size="small" icon={Copy} hideTooltip title={$t('runPage.overview.copyPath')} iconDescription={$t('runPage.overview.copyPath')} on:click={()=>copy(run.id,'path')}/></dd>
            <dt>{$t('runs.fields.updated')}</dt>
            <dd>{$date(run.updated)}</dd>
            <dt>{$t('runs.fields.historyCount')}</dt>
            <dd>{$number(run.history_count)}</dd>
            {#if record?.group_name}<dt>{$t('runs.fields.groupName')}</dt>
              <dd>{record.group_name}</dd>{/if}
            {#if record?.job_type}<dt>{$t('runs.fields.jobType')}</dt>
              <dd>{record.job_type}</dd>{/if}
            {#each [['runs.fields.host', record?.host], ['runs.fields.os', environment.os], ['runs.fields.python', environment.python], ['runs.fields.gitRemote', record?.git_remote], ['runs.fields.gitCommit', record?.git_commit], ['runs.fields.executable', environment.executable], ['runs.fields.cpuCount', environment.cpu_count], ['runs.fields.gpu', environment.gpu], ['runs.fields.gpuCount', environment.gpu_count], ['runs.fields.sdkVersion', environment.sdkVersion]] as [MessageKey, unknown][] as [label, value]}{#if value !== undefined && value !== null && value !== ''}<dt
                >
                  {$t(label)}
                </dt>
                <dd><JsonValue {value} /></dd>{/if}{/each}
            {#if typeof environment.memory?.total === 'number'}<dt>
                {$t('runPage.overview.memory')}
              </dt>
              <dd>
                {$t('common.units.gib', {
                  value: $number(environment.memory.total / 1024 ** 3, {
                    maximumFractionDigits: 2,
                  }),
                })}
              </dd>{/if}
            {#if command}<dt>{$t('runPage.overview.command')}</dt>
              <dd class="copy-value">
                <code>{command}</code
                >{#if !String(environment.os || '').startsWith('Windows')}<Button
                    kind="ghost"
                    size="small"
                    icon={Copy}
                    hideTooltip
                    title={$t('runPage.overview.copyCommand')}
                    iconDescription={$t('runPage.overview.copyCommand')}
                    on:click={() => copy(command, 'command')}
                  />{/if}
              </dd>{/if}
          </dl>
          <span role="status" class:bx--visually-hidden={!copied}>{copied==='path'?$t('runPage.overview.pathCopied'):copied==='command'?$t('runPage.overview.commandCopied'):''}</span>
          {#if copyError}<InlineNotification kind="error" title={$t(copyError)} on:close={()=>copyError=''}/>{/if}
          {#if alerts.length}<section class="run-alert-history"><h3>{$t('runPage.alerts.title')}</h3><ul>{#each alerts as alert}<li><div><Tag type={alert.severity==='ERROR'?'red':alert.severity==='WARN'?'warm-gray':'blue'}>{$t(alert.severity==='ERROR'?'runPage.alerts.error':alert.severity==='WARN'?'runPage.alerts.warning':'runPage.alerts.info')}</Tag><time>{$date(alert.created)}</time></div><strong>{alert.title}</strong><p>{alert.text}</p></li>{/each}</ul>{#if alerts.length===100}<p class="help-note">{$t('runPage.alerts.truncated')}</p>{/if}</section>{/if}
          {#if !record}<p role="status">{$t('runPage.loading')}</p>{:else if editing}<form
              class="form-stack"
              onsubmit={(event) => {
                event.preventDefault();
                void update();
              }}
            >
              <TextInput labelText={$t('runs.fields.displayName')} bind:value={name} /><TextInput
                labelText={$t('runs.fields.tags')}
                bind:value={tags}
                helperText={$t('runPage.edit.tagsHelp')}
              /><TextArea labelText={$t('runs.fields.notes')} bind:value={notes} />
              <div class="inline-form-actions">
                <Button size="small" type="submit" disabled={!name.trim()}
                  >{$t('runPage.edit.save')}</Button
                ><Button kind="ghost" size="small" on:click={() => (editing = false)}
                  >{$t('common.action.cancel')}</Button
                >
              </div>
            </form>{:else}<h3>{$t('runs.fields.notes')}</h3>
            <p>{record.notes || $t('runPage.details.noNotes')}</p>
            <h3>{$t('runs.fields.tags')}</h3>
            <p>{JSON.parse(record.tags || '[]').join(', ') || $t('runPage.details.noTags')}</p>
            <Button
              kind="tertiary"
              size="small"
              on:click={() => {
                name = record.display_name;
                notes = record.notes;
                tags = JSON.parse(record.tags).join(', ');
                editing = true;
              }}>{$t('runPage.edit.open')}</Button
            >{/if}
          <RunLedger
            run={run.id}
            project={run.entity + '/' + run.project}
            {onClaim}
            {onStudy}
          />
        </div></TabContent
      >
      <TabContent
        ><div class="content-inset metadata-section">
          {#if copyError}<InlineNotification
              kind="error"
              title={$t(copyError)}
              on:close={() => (copyError = '')}
            />{/if}
          {#if !record}<p role="status">
              {$t('runPage.loading')}
            </p>{:else if !shown.pinned.length && !shown.fields.length}<p class="empty-table">
              {$t(
                configSearch
                  ? 'runPage.fields.noMatches'
                  : Object.keys(JSON.parse(record.config || '{}')).length
                    ? 'runPage.fields.onlySystem'
                    : 'runPage.fields.noConfig',
              )}
            </p>{:else}<FieldTree
              pinned={shown.pinned}
              fields={shown.fields}
              {pinning}
              onToggle={toggleSection}
            />{/if}
        </div></TabContent
      >
      <TabContent
        ><div class="content-inset">
          {#if shownLogs.length}<pre class="logs">{shownLogs
                .map((line) => line.content)
                .join('\n')}</pre>{:else}<p class="empty-table">
              {$t(logs.length ? 'runPage.logs.noMatches' : 'runPage.logs.empty')}
            </p>{/if}
          {#if logs.length === 1000}<p class="help-note">
              {$t('runPage.logs.truncated')}
            </p>{/if}
        </div></TabContent
      >
      <TabContent
        ><div class="content-inset">
          {#if files.length}<DataTable
              tableHeaderTranslateWithId={(id) =>
                $t(id === 'columnSortAscending' ? 'common.table.sortAscending' : 'common.table.sortDescending')}
              rows={files.map((file) => ({
                ...file,
                id: file.name,
                size: $t('common.units.bytes', { count: file.size }),
                updated: $date(Date.parse(file.updated) / 1000),
              }))}
              headers={[
                { key: 'name', value: $t('runPage.files.columns.name') },
                { key: 'size', value: $t('runPage.files.columns.size') },
                { key: 'updated', value: $t('runPage.files.columns.updated') },
              ]}
              sortable
              size="compact"
              ><svelte:fragment slot="cell" let:cell
                >{#if cell.key === 'name'}<a
                    href={'/api/run-files?run=' +
                      encodeURIComponent(run.id) +
                      '&path=' +
                      encodeURIComponent(String(cell.value))}
                    download>{cell.value}</a
                  >{:else}{cell.value}{/if}</svelte:fragment
              ></DataTable
            >{:else}<p class="empty-table">{$t('runPage.files.empty')}</p>{/if}
        </div></TabContent
      >
      <TabContent
        ><div class="content-inset">
          {#each ['outputs', 'inputs'] as kind}<h3 class="table-heading">
              {$t(kind === 'outputs' ? 'runPage.artifacts.outputs' : 'runPage.artifacts.inputs')}
            </h3>
            {#each relations[kind] as artifact}<Button
                kind="ghost"
                size="small"
                href={artifactURL(run.entity + '/' + run.project, artifact.id)}
                on:click={(event) => interceptLink(event, () => onArtifact(artifact.id))}
                >{artifact.name}:v{artifact.version}</Button
              >{:else}<p class="empty-table">
                {$t(kind === 'outputs' ? 'runPage.artifacts.noOutputs' : 'runPage.artifacts.noInputs')}
              </p>{/each}
          {/each}
        </div></TabContent
      >
    </svelte:fragment>
  </Tabs>
</div>

<style>
.snapshot-note{margin:0;padding:.5rem 1rem;font-size:.875rem;line-height:1.4;color:var(--cds-text-secondary)}
</style>
