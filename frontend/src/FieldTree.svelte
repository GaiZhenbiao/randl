<script lang="ts">
  import ChevronRight from 'carbon-icons-svelte/lib/ChevronRight.svelte';
  import Checkmark from 'carbon-icons-svelte/lib/Checkmark.svelte';
  import Copy from 'carbon-icons-svelte/lib/Copy.svelte';
  import PinButton from './PinButton.svelte';
  import { t } from './i18n';
  import { childrenOf, copyText, leafText, type FieldPins, type FieldRow } from './field-tree';
  /**
   * A run's config as an outline: each field on one row, indented by depth, its value after its
   * key. Siblings align their values after their longest key, so opening a section moves
   * nothing outside it. Pinned fields come first as their own group, each led by its unpin
   * button.
   */
  let {
    pinned,
    fields,
    pinning,
    onToggle,
  }: {
    pinned: FieldRow[];
    fields: FieldRow[];
    /** Pin buttons on every row; omitted, the tree offers none. */
    pinning?: FieldPins;
    onToggle: (group: 'pinned' | 'fields', path: string) => void;
  } = $props();
  let status = $state(''),
    copiedRow = $state(''),
    failed = $state(false),
    statusTimer: ReturnType<typeof setTimeout>;

  /** The label split where the query matched, with a path's parents dimmed. */
  function parts(row: FieldRow) {
    const label = row.label,
      // A label longer than the key is a path: everything before the field's own name is dimmed.
      prefix = label !== row.node.key ? label.length - row.node.name.length : 0,
      cuts = [...new Set([0, prefix, ...(row.match || []), label.length])].sort((a, b) => a - b);
    return cuts.slice(0, -1).map((start, index) => ({
      text: label.slice(start, cuts[index + 1]),
      dim: start < prefix,
      mark: !!row.match && start >= row.match[0] && start < row.match[1],
    }));
  }
  function kind(value: unknown) {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'string') return value ? 'string' : 'empty';
    return typeof value;
  }
  async function copy(row: FieldRow) {
    try {
      await navigator.clipboard.writeText(copyText(row.node.value));
      status = $t('runPage.fields.copied', { key: row.node.path });
      copiedRow = row.id;
      failed = false;
    } catch {
      status = $t('common.clipboard.failed');
      copiedRow = '';
      failed = true;
    }
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      status = copiedRow = '';
      failed = false;
    }, 2000);
  }
</script>

<!-- Long keys wrap after a `_`, `.` or `/` before they wrap mid-word. -->
{#snippet chunked(text: string)}{#each text.split(/(?<=[._/])/) as chunk}{chunk}<wbr
    />{/each}{/snippet}

{#snippet label(row: FieldRow)}{#each parts(row) as part}<span class:dim={part.dim}
      >{#if part.mark}<mark>{@render chunked(part.text)}</mark>{:else}{@render chunked(
          part.text,
        )}{/if}</span
    >{/each}{/snippet}

{#snippet rowsOf(group: 'pinned' | 'fields', rows: FieldRow[])}
  {#each rows as row (row.id)}
    {@const lead = !!pinning && group === 'pinned' && !row.depth}
    <div
      class="field-row"
      class:section={row.node.kind === 'section'}
      class:lead
      role="row"
      style:--depth={row.depth}
      style:--width={row.width}
    >
      <div class="field-key" role="rowheader">
        {#if lead && pinning}<PinButton
            path={row.node.path}
            {pinning}
          />{/if}{#if row.node.kind === 'section'}<button
            type="button"
            class="field-toggle"
            aria-expanded={row.open}
            title={row.node.path}
            onclick={() => onToggle(group, row.node.path)}
            ><ChevronRight size={16} class="field-chevron" /><span class="field-label"
              >{@render label(row)}</span
            ></button
          ><span class="field-count"
            >{$t(Array.isArray(row.node.value) ? 'json.items' : 'json.fields', {
              count: childrenOf(row.node).length,
            })}</span
          >{:else}<span class="field-label leaf" title={row.node.path}>{@render label(row)}</span
          >{/if}
        {#if pinning && !lead}<PinButton path={row.node.path} {pinning} />{/if}
      </div>
      <div class="field-value" role="cell">
        {#if row.missing}<span class="field-missing">{$t('runPage.fields.notLogged')}</span>
        {:else if row.node.kind !== 'section'}<span class="config-value {kind(row.node.value)}"
            >{kind(row.node.value) === 'empty' ? '""' : leafText(row.node.value)}</span
          >{/if}
        {#if !row.missing}<button
            type="button"
            class="field-copy"
            aria-label={$t('runPage.fields.copyValueOf', { key: row.node.path })}
            title={$t('runPage.fields.copyValue')}
            onclick={() => copy(row)}
            >{#if copiedRow === row.id}<Checkmark size={16} />{:else}<Copy size={16} />{/if}</button
          >{/if}
      </div>
    </div>
  {/each}
{/snippet}

{#if failed}<p class="field-copy-error" role="alert">{status}</p>{/if}
<div
  class="field-tree"
  class:pinnable={!!pinning}
  role="table"
  aria-label={$t('runPage.tabs.config')}
>
  {#if pinned.length}<div
      role="rowgroup"
      class="pinned-group"
      aria-label={$t('runPage.fields.pinnedGroup')}
    >
      <div class="field-group" aria-hidden="true">{$t('runPage.fields.pinnedGroup')}</div>
      {@render rowsOf('pinned', pinned)}
    </div>{/if}
  {#if fields.length}<div
      role="rowgroup"
      aria-label={pinned.length ? $t('runPage.fields.allFields') : undefined}
    >
      {#if pinned.length}<div class="field-group" aria-hidden="true">
          {$t('runPage.fields.allFields')}
        </div>{/if}
      {@render rowsOf('fields', fields)}
    </div>{/if}
</div>
<span role="status" class="bx--visually-hidden">{failed ? '' : status}</span>

<style>
  /*
   * Keys and values share one monospace face without Carbon's letter spacing, so a character
   * is exactly 1ch wide on every row and a key fits the width counted for it.
   */
  .field-tree {
    border: 1px solid var(--cds-ui-03);
    background: var(--cds-ui-01);
    font-family: 'IBM Plex Mono', monospace;
    font-size: 0.8125rem;
    line-height: 1.25rem;
    letter-spacing: 0;
  }
  .field-group,
  .field-count,
  .field-missing {
    font-family: 'IBM Plex Sans', sans-serif;
  }
  .field-group {
    padding: 8px 12px 2px;
    color: var(--cds-text-02);
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.32px;
  }
  [role='rowgroup'] + [role='rowgroup'] .field-group {
    border-top: 1px solid var(--cds-ui-03);
  }
  /*
   * Keys indent 2ch a level. While the pointer is over the tree, each row draws a guide under
   * the chevron of every section it sits in; the rows touch, so each guide runs unbroken from
   * its section down to the section's last field. The pinned group keeps a gutter on the left
   * for its unpin buttons.
   */
  .field-row {
    --start: 12px;
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 0 4px;
    min-height: 28px;
    padding: 4px 12px 4px calc(var(--start) + var(--depth) * 2ch);
    background-position: var(--start) 0;
    background-size: calc(var(--depth) * 2ch) 100%;
    background-repeat: no-repeat;
  }
  .field-tree:hover .field-row {
    background-image: repeating-linear-gradient(
      to right,
      transparent 0 7px,
      var(--cds-ui-03) 7px 8px,
      transparent 8px 2ch
    );
  }
  .pinned-group .field-row {
    --start: 40px;
  }
  .field-row:hover {
    background-color: var(--cds-hover-ui);
  }
  /*
   * A field's key takes its sibling fields' longest key, the chevron's room and the pin's, so
   * their values line up. When the key and a short value cannot share the row, the value goes
   * under the key rather than the key breaking; only a key wider than the whole row wraps. A
   * section's key is as wide as its name, with its field count and pin just after it.
   */
  .field-key {
    display: flex;
    flex: none;
    align-items: flex-start;
    gap: 4px;
    width: calc(var(--width) * 1ch + 24px);
    max-width: 100%;
  }
  .pinnable .field-key {
    width: calc(var(--width) * 1ch + 52px);
  }
  /* A pinned field's unpin button sits in the gutter before it, so it takes no room here. */
  .pinnable .lead .field-key {
    width: calc(var(--width) * 1ch + 24px);
  }
  .lead .field-key > :global(.field-pin:first-child) {
    margin-left: -28px;
  }
  .section .field-key,
  .pinnable .section .field-key {
    flex: 0 1 auto;
    width: auto;
    min-width: 0;
  }
  .field-count {
    flex: none;
    margin-left: 8px;
  }
  .field-toggle {
    display: flex;
    align-items: flex-start;
    min-width: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .field-toggle :global(.field-chevron) {
    flex: none;
    margin: 2px 4px 0 0;
    color: var(--cds-icon-02);
    transition: transform 110ms;
  }
  .field-toggle[aria-expanded='true'] :global(.field-chevron) {
    transform: rotate(90deg);
  }
  .field-toggle:focus-visible {
    outline: 2px solid var(--cds-focus);
    outline-offset: -2px;
  }
  .field-label {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .field-label.leaf {
    padding-left: 20px;
  }
  .dim {
    color: var(--cds-text-02);
  }
  mark {
    background: var(--cds-highlight, #d0e2ff);
    color: inherit;
  }
  /*
   * The margin keeps a value 24px after its key; when the value goes under its key, the same
   * margin indents it to the key's name past the chevron.
   */
  .field-value {
    display: flex;
    flex: 1 1 0;
    align-items: flex-start;
    gap: 4px;
    min-width: min(16ch, 100% - 20px);
    margin-left: 20px;
  }
  /* A section has no value, so its copy button never leaves its key's line. */
  .field-row.section {
    flex-wrap: nowrap;
  }
  .section .field-value {
    min-width: 0;
  }
  .config-value {
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .config-value.number,
  .config-value.boolean {
    color: var(--cds-link-01);
  }
  .config-value.null,
  .config-value.empty,
  .field-count,
  .field-missing {
    color: var(--cds-text-02);
  }
  .field-missing {
    font-style: italic;
  }
  .field-copy-error {
    margin-bottom: 8px;
    color: var(--cds-text-error, var(--cds-support-01));
    font-size: 0.875rem;
  }
  .field-copy {
    display: grid;
    flex: none;
    place-items: center;
    width: 24px;
    height: 20px;
    margin-left: auto;
    padding: 0;
    border: 0;
    background: none;
    color: var(--cds-icon-02);
    cursor: pointer;
    opacity: 0;
  }
  .field-row:hover .field-copy,
  .field-copy:focus-visible,
  .field-row:hover :global(.field-pin) {
    opacity: 1;
  }
  @media (hover: none) {
    .field-copy {
      opacity: 1;
    }
  }
  @media (max-width: 759px) {
    .field-row {
      --start: 8px;
      padding-right: 8px;
    }
    .pinned-group .field-row {
      --start: 36px;
    }
  }
</style>
