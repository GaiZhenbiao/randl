<script lang="ts">
  // The sort button of the Studies and Knowledge lists (list-sort.ts): the page's own order, or
  // last modified or created, newest or oldest first. A dot marks an order other than the page's.
  import { Button, Select, SelectItem } from 'carbon-components-svelte';
  import SortAscending from 'carbon-icons-svelte/lib/SortAscending.svelte';
  import SortDescending from 'carbon-icons-svelte/lib/SortDescending.svelte';
  import ContextPopover from './ContextPopover.svelte';
  import { t } from './i18n';
  import type { ListSort, SortField, SortOrder } from './list-sort';

  let {
    sort = $bindable(),
    title,
    defaultLabel,
  }: {
    sort: ListSort;
    /** The popover's title, such as "Sort studies". */
    title: string;
    /** What the page's own order is called. */
    defaultLabel: string;
  } = $props();

  let anchor = $state<HTMLElement | null>(null);
  const fieldLabel = $derived(
    sort.field === 'updated'
      ? $t('common.listSort.updated')
      : sort.field === 'created'
        ? $t('common.listSort.created')
        : defaultLabel,
  );
  const label = $derived(
    sort.field === 'default'
      ? $t('common.listSort.buttonDefault', { field: fieldLabel })
      : $t('common.listSort.buttonOrdered', {
          field: fieldLabel,
          order: $t(sort.order === 'asc' ? 'common.listSort.oldest' : 'common.listSort.newest'),
        }),
  );
</script>

<span class="list-sort"
  ><Button
    kind="ghost"
    size="small"
    icon={sort.field !== 'default' && sort.order === 'asc' ? SortAscending : SortDescending}
    hideTooltip
    title={label}
    iconDescription={$t('common.listSort.button')}
    aria-haspopup="dialog"
    aria-expanded={!!anchor}
    on:click={(event) => (anchor = anchor ? null : (event.currentTarget as HTMLElement))}
  />{#if sort.field !== 'default'}<span class="list-sort-dot" aria-hidden="true"></span>{/if}</span
>
{#if anchor}<ContextPopover {anchor} {title} onClose={() => (anchor = null)} width={280}
    ><div class="form-stack">
      <Select
        labelText={$t('common.listSort.field')}
        selected={sort.field}
        on:change={(event) =>
          (sort = { ...sort, field: (event.target as HTMLSelectElement).value as SortField })}
        ><SelectItem value="default" text={defaultLabel} /><SelectItem
          value="updated"
          text={$t('common.listSort.updated')}
        /><SelectItem value="created" text={$t('common.listSort.created')} /></Select
      ><Select
        labelText={$t('common.listSort.order')}
        selected={sort.order}
        disabled={sort.field === 'default'}
        on:change={(event) =>
          (sort = { ...sort, order: (event.target as HTMLSelectElement).value as SortOrder })}
        ><SelectItem value="desc" text={$t('common.listSort.newest')} /><SelectItem
          value="asc"
          text={$t('common.listSort.oldest')}
        /></Select
      >
    </div></ContextPopover
  >{/if}

<style>
  .list-sort {
    position: relative;
    display: inline-flex;
    margin-left: auto;
  }
  .list-sort-dot {
    position: absolute;
    top: 5px;
    right: 5px;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    pointer-events: none;
    background: var(--cds-interactive-04);
  }
</style>
