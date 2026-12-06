<script lang="ts">
  // A project's areas (tmp/studies-design.md, "Areas"): the ordered list that groups its
  // studies and claims. Each change saves at once. Renaming an area renames it on every study
  // and claim; an area still in use cannot be removed.
  import { onMount, tick } from 'svelte';
  import { Button, InlineNotification, TextInput } from 'carbon-components-svelte';
  import Add from 'carbon-icons-svelte/lib/Add.svelte';
  import ArrowDown from 'carbon-icons-svelte/lib/ArrowDown.svelte';
  import ArrowUp from 'carbon-icons-svelte/lib/ArrowUp.svelte';
  import Draggable from 'carbon-icons-svelte/lib/Draggable.svelte';
  import Edit from 'carbon-icons-svelte/lib/Edit.svelte';
  import TrashCan from 'carbon-icons-svelte/lib/TrashCan.svelte';
  import { apiMessage, tool } from './api';
  import { t, type Message } from './i18n';
  let { project }: { project: string } = $props();
  const maxAreas = 50,
    maxLength = 80;
  let areas = $state<string[] | null>(null),
    error = $state<Message>(''),
    status = $state<Message>(''),
    saving = $state(false),
    added = $state(''),
    renaming = $state<{ from: string; value: string } | null>(null);
  let list = $state<HTMLElement>();
  async function load() {
    try {
      areas = (await tool('project_areas_get', { id: project })).areas;
    } catch (reason) {
      error = apiMessage(reason);
    }
  }
  onMount(load);
  /** Sends one change and shows the list the server kept. */
  async function update(change: { areas?: string[]; rename?: { from: string; to: string } }) {
    saving = true;
    error = '';
    status = '';
    try {
      const result = await tool('project_areas_update', { id: project, ...change });
      if (Array.isArray(result?.areas)) areas = result.areas;
      else await load();
      status = 'projects.saved';
      return true;
    } catch (reason) {
      error = apiMessage(reason);
      return false;
    } finally {
      saving = false;
    }
  }
  /** Why a name cannot be used, or '' when it can. */
  function invalid(name: string, except = ''): Message {
    const value = name.trim();
    if (!value) return 'projects.areas.errors.required';
    if (value.length > maxLength) return 'projects.areas.errors.tooLong';
    if (value !== except && areas?.includes(value)) return 'projects.areas.errors.duplicate';
    return '';
  }
  let addInvalid = $derived(added.trim() ? invalid(added) : '');
  async function add() {
    if (!areas || invalid(added) || areas.length >= maxAreas) return;
    if (await update({ areas: [...areas, added.trim()] })) added = '';
  }
  async function rename() {
    if (!renaming || invalid(renaming.value, renaming.from)) return;
    const to = renaming.value.trim(),
      from = renaming.from;
    if (to === from || (await update({ rename: { from, to } }))) {
      renaming = null;
      await tick();
      list?.querySelector<HTMLElement>(`[data-area="${CSS.escape(to)}"] .areas-rename`)?.focus();
    }
  }
  async function startRename(name: string) {
    renaming = { from: name, value: name };
    await tick();
    list?.querySelector<HTMLInputElement>('.areas-row input')?.focus();
  }
  const remove = (name: string) =>
    areas && update({ areas: areas.filter((area) => area !== name) });
  /** Moves an area from one place to another, then keeps focus on the control used. */
  async function move(from: number, to: number, focus?: string) {
    if (!areas || to < 0 || to >= areas.length || from === to) return;
    const next = [...areas],
      [name] = next.splice(from, 1);
    next.splice(to, 0, name);
    await update({ areas: next });
    if (!focus) return;
    await tick();
    const row = list?.querySelector<HTMLElement>(`[data-area="${CSS.escape(name)}"]`);
    (
      row?.querySelector<HTMLButtonElement>(focus + ':not([disabled])') ??
      row?.querySelector('button')
    )?.focus();
  }
  // Dragging by the handle; the Move up and Move down buttons do the same from the keyboard.
  let dragging = $state<number | null>(null),
    over = $state<number | null>(null);
</script>

<div class="areas-settings">
  {#if error}<InlineNotification
      kind="error"
      lowContrast
      title={$t('projects.areas.errors.saveFailed')}
      subtitle={$t(error)}
      closeButtonDescription={$t('common.notification.close')}
      on:close={() => (error = '')}
    />{/if}
  {#if areas === null}{#if !error}<p class="areas-muted">{$t('common.status.loading')}</p>{/if}
  {:else}
    {#if !areas.length}<p class="areas-muted">{$t('projects.areas.empty')}</p>
    {:else}<ol class="areas-list" aria-label={$t('projects.areas.list')} bind:this={list}>
        {#each areas as name, index (name)}<li
            class="areas-row"
            class:over={over === index && dragging !== null && dragging !== index}
            data-area={name}
            draggable={dragging === index}
            ondragstart={(event) => {
              event.dataTransfer?.setData('text/plain', name);
              if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
            }}
            ondragover={(event) => {
              if (dragging === null) return;
              event.preventDefault();
              over = index;
            }}
            ondrop={(event) => {
              event.preventDefault();
              const from = dragging;
              dragging = over = null;
              if (from !== null) void move(from, index);
            }}
            ondragend={() => (dragging = over = null)}
          >
            <span
              class="areas-handle"
              title={$t('projects.areas.drag')}
              aria-hidden="true"
              onpointerdown={() => (dragging = index)}
              onpointerup={() => {
                if (over === null) dragging = null;
              }}><Draggable size={16} /></span
            >
            {#if renaming?.from === name}<form
                class="areas-rename-form"
                onsubmit={(event) => {
                  event.preventDefault();
                  void rename();
                }}
              >
                <TextInput
                  size="sm"
                  labelText={$t('projects.areas.rename.label', { area: name })}
                  hideLabel
                  bind:value={renaming.value}
                  maxlength={maxLength}
                  invalid={!!invalid(renaming.value, name)}
                  invalidText={$t(invalid(renaming.value, name))}
                  disabled={saving}
                  on:keydown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      renaming = null;
                    }
                  }}
                />
                <Button
                  size="small"
                  type="submit"
                  disabled={saving || !!invalid(renaming.value, name)}
                  >{$t('projects.areas.rename.save')}</Button
                ><Button kind="ghost" size="small" on:click={() => (renaming = null)}
                  >{$t('common.action.cancel')}</Button
                >
              </form>{:else}<span class="areas-name">{name}</span>
              <span class="areas-actions"
                ><Button
                  kind="ghost"
                  size="small"
                  icon={ArrowUp}
                  class="areas-up"
                  iconDescription={$t('projects.areas.moveUp', { area: name })}
                  tooltipPosition="bottom"
                  disabled={saving || index === 0}
                  on:click={() => move(index, index - 1, '.areas-up')}
                /><Button
                  kind="ghost"
                  size="small"
                  icon={ArrowDown}
                  class="areas-down"
                  iconDescription={$t('projects.areas.moveDown', { area: name })}
                  tooltipPosition="bottom"
                  disabled={saving || index === areas.length - 1}
                  on:click={() => move(index, index + 1, '.areas-down')}
                /><Button
                  kind="ghost"
                  size="small"
                  icon={Edit}
                  class="areas-rename"
                  iconDescription={$t('projects.areas.rename.open', { area: name })}
                  tooltipPosition="bottom"
                  disabled={saving}
                  on:click={() => startRename(name)}
                /><Button
                  kind="ghost"
                  size="small"
                  icon={TrashCan}
                  iconDescription={$t('projects.areas.remove', { area: name })}
                  tooltipPosition="bottom"
                  tooltipAlignment="end"
                  disabled={saving}
                  on:click={() => remove(name)}
                /></span
              >{/if}
          </li>{/each}
      </ol>{/if}
    <form
      class="areas-add"
      onsubmit={(event) => {
        event.preventDefault();
        void add();
      }}
    >
      <TextInput
        size="sm"
        labelText={$t('projects.areas.add.label')}
        bind:value={added}
        maxlength={maxLength}
        invalid={!!addInvalid}
        invalidText={$t(addInvalid)}
        helperText={areas.length >= maxAreas
          ? $t('projects.areas.add.limit', { count: maxAreas })
          : ''}
        disabled={saving || areas.length >= maxAreas}
      />
      <Button
        kind="tertiary"
        size="small"
        type="submit"
        icon={Add}
        disabled={saving || !added.trim() || !!addInvalid || areas.length >= maxAreas}
        >{$t('projects.areas.add.action')}</Button
      >
    </form>
    <span class="areas-status" role="status">{$t(status)}</span>
  {/if}
</div>

<style>
  .areas-settings {
    display: grid;
    gap: 1rem;
    min-width: 0;
  }
  .areas-muted,
  .areas-status {
    font-size: 0.875rem;
    color: var(--cds-text-secondary, var(--cds-text-02));
  }
  .areas-status:empty {
    display: none;
  }
  .areas-list {
    display: grid;
    border-top: 1px solid var(--cds-border-subtle-01, var(--cds-ui-03));
  }
  .areas-row {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 0 0 0 8px;
    border-bottom: 1px solid var(--cds-border-subtle-01, var(--cds-ui-03));
    font-size: 0.875rem;
  }
  .areas-row.over {
    box-shadow: inset 0 2px 0 var(--cds-focus);
  }
  .areas-handle {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 32px;
    cursor: grab;
    touch-action: none;
  }
  .areas-handle :global(svg) {
    fill: var(--cds-icon-secondary, var(--cds-icon-02));
  }
  .areas-name {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .areas-actions {
    display: flex;
  }
  .areas-rename-form {
    display: flex;
    grid-column: 2 / -1;
    align-items: flex-start;
    gap: 8px;
    padding: 4px 0;
  }
  .areas-rename-form :global(.bx--form-item) {
    flex: 1 1 auto;
    min-width: 0;
  }
  .areas-add {
    display: flex;
    align-items: flex-end;
    gap: 8px;
  }
  .areas-add :global(.bx--form-item) {
    flex: 1 1 auto;
    min-width: 0;
  }
</style>
