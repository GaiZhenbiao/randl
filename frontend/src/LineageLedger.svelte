<script lang="ts">
  // The ledger beside a run in the Lineage panel: its plan (for a planned run), whether it is
  // the current best recipe, the chosen runs compared with it at matched updates, its journal,
  // the studies it belongs to and the claims citing it (RunLedger), and the evidence about it.
  import RunName from './RunName.svelte';
  import { Button, InlineNotification, TextArea } from 'carbon-components-svelte';
  import RunLedger from './RunLedger.svelte';
  import LedgerSource from './LedgerSource.svelte';
  import { tool, apiMessage } from './api';
  import { t, number, date, type Message } from './i18n';
  import {
    formatMetric,
    type ConfigChange,
    type LineageGraph,
    type LineageNode,
  } from './lineage-graph';
  import { formatBytes, planPlace, runURL } from './ui';
  let {
    node,
    graph,
    picked,
    onSelect,
    onPage,
    onChanged,
  }: {
    node: LineageNode;
    graph: LineageGraph;
    /** The chosen runs, compared with this one. */
    picked: string[];
    onSelect: (id: string) => void;
    onPage: (page: string, params?: Record<string, string>) => void;
    /** Reloads the graph after a change it shows (the recipe). */
    onChanged: () => void;
  } = $props();
  type Compared = {
    run: string;
    matched: number;
    meanDiff: number | null;
    last: { x: number; diff: number } | null;
  };
  let compared = $state<Compared[] | null>(null),
    error = $state<Message>(''),
    reason = $state(''),
    promoting = $state(false),
    busy = $state(false);
  const nameOf = (id: string) => graph.nodes.find((other) => other.id === id)?.display_name ?? id;
  const shortOf = (id: string) => nameOf(id).split('_')[0];

  // Chosen runs at matched updates of the lineage metric.
  // At most this many chosen runs are compared, once the selection has settled.
  const compareLimit = 50;
  let comparedKey = '';
  $effect(() => {
    const runs = picked.filter((id) => id !== node.id).slice(0, compareLimit),
      metric = graph.settings.metric,
      key = JSON.stringify([node.id, runs, metric]);
    if (key === comparedKey) return;
    comparedKey = key;
    compared = null;
    if (node.planned || !runs.length || !metric) return;
    const timer = setTimeout(() => {
      tool('runs_compare', { baseline: node.id, runs, metric }).then(
        (result) => {
          if (comparedKey === key) compared = result.runs;
        },
        (reason) => {
          if (comparedKey === key) error = apiMessage(reason);
        },
      );
    }, 300);
    return () => clearTimeout(timer);
  });

  // A planned run's config changes against its baseline (else where it starts), as randl derives them.
  let planChanges = $state<{
    against: { run: string; name: string; as: string } | null;
    count: number;
    keys: ConfigChange[];
  } | null>(null);
  $effect(() => {
    const plan = node.planned;
    planChanges = null;
    if (!plan?.config_yaml) return;
    let current = true;
    tool('plan_derive', { project: graph.project, id: plan.id }).then(
      (result) => {
        if (current) planChanges = result.changes;
      },
      () => {},
    );
    return () => (current = false);
  });
  const shownValue = (value: unknown) =>
    value === undefined
      ? $t('plans.edit.unset')
      : typeof value === 'number' &&
          value !== 0 &&
          (Math.abs(value) < 1e-3 || Math.abs(value) >= 1e7)
        ? value.toExponential()
        : typeof value === 'string'
          ? value
          : JSON.stringify(value);

  async function promote() {
    busy = true;
    error = '';
    try {
      await tool('recipe_set', { project: graph.project, run: node.id, reason: reason.trim() });
      promoting = false;
      reason = '';
      onChanged();
    } catch (reason) {
      error = apiMessage(reason);
    } finally {
      busy = false;
    }
  }
  let evidence = $derived(graph.nodes.filter((other) => other.examines.includes(node.id)));
  // Uploaded evidence files are on the run page's Files tab.
  let filesURL = $derived.by(() => {
    const [entity, project, name] = node.id.split('/');
    return runURL({ entity, project, name }, 'files');
  });
  const signed = (value: number) =>
    (value > 0 ? '+' : '') + formatMetric(value, graph.settings.scale, $number);
</script>

{#if error}<InlineNotification
    lowContrast
    kind="error"
    title={$t('lineage.ledger.errors.failed')}
    subtitle={$t(error)}
    closeButtonDescription={$t('common.notification.close')}
    on:close={() => (error = '')}
  />{/if}

{#if node.planned}{@const plan = node.planned}
  <section class="lineage-story">
    <h3>{$t('lineage.plan.title')}</h3>
    <dl class="lineage-facts">
      {#if plan.starts_from}{@const start = plan.starts_from}
        <div>
          <dt>
            {$t(start.relation === 'resume' ? 'plans.edit.resumeRun' : 'lineage.plan.parent')}
          </dt>
          <dd>
            {#if start.run}<RunName
                id={start.run}
                name={nameOf(start.run)}
                onclick={() => onSelect(start.run!)}
              />{:else}<code class="plan-checkpoint">{start.checkpoint}</code>{/if}{start.update ===
            null
              ? ''
              : ' @' + $number(start.update)}
          </dd>
        </div>{/if}
      {#if plan.updates != null}<div>
          <dt>{$t('plans.edit.updates')}</dt>
          <dd>{$number(plan.updates)}</dd>
        </div>{/if}
      {#if plan.baseline}<div>
          <dt>{$t('lineage.plan.baseline')}</dt>
          <dd>
            <RunName
              id={plan.baseline}
              name={nameOf(plan.baseline)}
              onclick={() => onSelect(plan.baseline!)}
            />
          </dd>
        </div>{/if}
      {#if plan.rule}<div>
          <dt>{$t('lineage.plan.rule')}</dt>
          <dd class="lineage-hypothesis">{plan.rule}</dd>
        </div>{/if}
      {#if plan.after}{@const ofPlan =
          plan.after.startsWith('plan:') ||
          (graph.plans.some((item) => item.id === plan.after) &&
            !graph.nodes.some((other) => other.id === plan.after && !other.planned))}
        <div>
          <dt>{$t('plans.after.label')}</dt>
          <dd>
            {ofPlan
              ? (graph.plans.find((item) => item.id === plan.after!.replace(/^plan:/, ''))?.name ??
                plan.after.replace(/^plan:/, ''))
              : nameOf(plan.after)}
            {$t(ofPlan ? 'plans.after.starts' : 'plans.after.ends')}
          </dd>
        </div>{/if}
      {#if planPlace(plan, $t)}<div>
          <dt>{$t('lineage.plan.where')}</dt>
          <dd>{planPlace(plan, $t)}</dd>
        </div>{/if}
    </dl>
    {#if planChanges?.against}<h3>
        {$t(
          planChanges.against.as === 'baseline'
            ? 'plans.edit.changesBaseline'
            : 'plans.edit.changesParent',
          { count: $number(planChanges.count) },
        )}
      </h3>
      {#if planChanges.keys.length}<ul class="plan-change-list">
          {#each planChanges.keys.slice(0, 20) as change (change.key)}<li>
              <code>{change.key}</code>
              <span>{shownValue(change.from)} → {shownValue(change.to)}</span>
            </li>{/each}
        </ul>{:else}<p class="lineage-muted">{$t('plans.edit.changesNone')}</p>{/if}{/if}
    <p class="lineage-muted"><LedgerSource source={plan.source} /></p>
  </section>
{:else}
  <section>
    <h3>{$t('lineage.recipe.title')}</h3>
    {#if graph.recipe?.run === node.id}<p>
        {$t('lineage.recipe.since', { date: $date(graph.recipe.since, true) })}
      </p>
      <p class="lineage-hypothesis">{graph.recipe.reason}</p>
      <p class="lineage-muted"><LedgerSource source={graph.recipe.source} /></p>
    {:else if promoting}<div class="form-stack">
        <TextArea labelText={$t('lineage.recipe.reason')} rows={2} bind:value={reason} />
        <div class="lineage-actions">
          <Button size="small" disabled={busy || !reason.trim()} on:click={promote}
            >{$t('lineage.recipe.promote')}</Button
          ><Button kind="ghost" size="small" on:click={() => (promoting = false)}
            >{$t('common.action.cancel')}</Button
          >
        </div>
      </div>
    {:else}<p class="lineage-muted">
        {graph.recipe
          ? $t('lineage.recipe.elsewhere', { run: shortOf(graph.recipe.run) })
          : $t('lineage.recipe.none')}
      </p>
      <Button kind="tertiary" size="small" on:click={() => (promoting = true)}
        >{$t('lineage.recipe.promote')}</Button
      >{/if}
  </section>

  {#if compared?.length}<section>
      <h3>{$t('lineage.compare.title')}</h3>
      <p class="lineage-muted">{$t('lineage.compare.help', { metric: graph.settings.metric })}</p>
      <table class="lineage-compare">
        <thead
          ><tr
            ><th>{$t('lineage.compare.run')}</th><th>{$t('lineage.compare.matched')}</th><th
              >{$t('lineage.compare.mean')}</th
            ><th>{$t('lineage.compare.last')}</th></tr
          ></thead
        >
        <tbody>
          {#each compared as row (row.run)}<tr>
              <td
                ><RunName
                  id={row.run}
                  name={nameOf(row.run)}
                  onclick={() => onSelect(row.run)}
                /></td
              >
              <td>{$number(row.matched)}</td>
              <td>{row.meanDiff === null ? '–' : signed(row.meanDiff)}</td>
              <td
                >{row.last
                  ? signed(row.last.diff) + ' @' + $number(row.last.x, { notation: 'compact' })
                  : '–'}</td
              >
            </tr>{/each}
        </tbody>
      </table>
    </section>{/if}

  <RunLedger
    run={node.id}
    project={graph.project}
    onClaim={(id) => onPage('knowledge', { claim: id })}
    onStudy={(id) => onPage('studies', { study: id })}
  />

  {#if node.files.length}<section>
      <h3>{$t('lineage.evidence.files')}</h3>
      <ul class="lineage-children">
        {#each node.files as file, position (position)}<li>
            {#if file.upload}<a class="bx--link" href={filesURL}>{file.name}</a>{:else}<span
                >{file.name}</span
              ><span class="lineage-muted"
                >{' · ' + [file.host, file.path].filter(Boolean).join(':')}{file.bytes === undefined
                  ? ''
                  : ' · ' + formatBytes(file.bytes, $number)}</span
              >{/if}
          </li>{/each}
      </ul>
    </section>{/if}

  {#if evidence.length || node.examines.length}<section>
      <h3>{$t('lineage.evidence.title')}</h3>
      <ul class="lineage-children">
        {#each evidence as item (item.id)}<li>
            <RunName
              id={item.id}
              name={item.display_name}
              onclick={() => onSelect(item.id)}
            />{#if item.jobType}<span class="lineage-muted"> · {item.jobType}</span>{/if}
          </li>{/each}
        {#each node.examines as id (id)}<li>
            {$t('lineage.evidence.examines')}
            <RunName {id} name={nameOf(id)} onclick={() => onSelect(id)} />
          </li>{/each}
      </ul>
    </section>{/if}
{/if}
