<script module lang="ts">
  /** One row of the menu: an extension, whether it shows, and why it cannot when it cannot. */
  export type MenuItem = { id: string; name: string; on: boolean; notice?: string };
</script>

<script lang="ts">
  import { t } from './i18n';
  import { untrack } from 'svelte';
  import { Button, InlineNotification, Toggle } from 'carbon-components-svelte';
  import ContextPopover from './ContextPopover.svelte';

  // The extensions menu of an item (docs/reference/panel-extensions.md): a switch per extension
  // that can show here, Show all and Hide all, and a notice for each extension the item's data
  // asks for that cannot show, or for data that cannot be read. A switch changes the panel's
  // choice, so it applies to every item of the panel.
  let {
    anchor,
    items,
    notice,
    onchange,
    onclose,
  }: {
    anchor: HTMLElement;
    items: MenuItem[];
    /** Why the item's companion data is not read, when it is not. */
    notice?: string;
    /** The extensions whose state the viewer changed, with their new state. */
    onchange: (changes: Record<string, boolean>) => void;
    onclose: () => void;
  } = $props();
  // The menu keeps its own switches from the state it opened with.
  let state = $state<Record<string, boolean>>(
    untrack(() => Object.fromEntries(items.map((item) => [item.id, item.on]))),
  );
  const usable = $derived(items.filter((item) => !item.notice));
  function set(ids: string[], value: boolean) {
    const changes: Record<string, boolean> = {};
    for (const id of ids)
      if (state[id] !== value) {
        state[id] = value;
        changes[id] = value;
      }
    if (Object.keys(changes).length) onchange(changes);
  }
</script>

<ContextPopover {anchor} title={$t('extensions.menu.title')} onClose={onclose} width={300}>
  <div class="extension-menu">
    {#if notice}<InlineNotification
        kind="warning"
        lowContrast
        hideCloseButton
        title={$t('extensions.menu.dataIgnored')}
        subtitle={notice}
      />{/if}
    {#if !items.length}<p class="extension-menu-status">{$t('extensions.menu.empty')}</p>{:else}
      {#if usable.length > 1}<div class="extension-menu-all">
          <Button
            kind="ghost"
            size="small"
            disabled={usable.every((item) => state[item.id])}
            on:click={() =>
              set(
                usable.map((item) => item.id),
                true,
              )}>{$t('extensions.menu.showAll')}</Button
          ><Button
            kind="ghost"
            size="small"
            disabled={usable.every((item) => !state[item.id])}
            on:click={() =>
              set(
                usable.map((item) => item.id),
                false,
              )}>{$t('extensions.menu.hideAll')}</Button
          >
        </div>{/if}
      <ul>
        {#each items as item (item.id)}<li>
            <Toggle
              size="sm"
              labelText={item.name}
              labelA={$t('extensions.menu.off')}
              labelB={$t('extensions.menu.on')}
              disabled={!!item.notice}
              toggled={!item.notice && !!state[item.id]}
              on:toggle={(event) => set([item.id], event.detail.toggled)}
            />
            {#if item.notice}<p class="extension-menu-status">{item.notice}</p>{/if}
          </li>{/each}
      </ul>
    {/if}
  </div>
</ContextPopover>
