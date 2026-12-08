<script lang="ts">
  import Pin from 'carbon-icons-svelte/lib/Pin.svelte';
  import PinFilled from 'carbon-icons-svelte/lib/PinFilled.svelte';
  import { t } from './i18n';
  import type { FieldPins } from './field-search';
  /** Pins or unpins one config path for every run's Config tab. */
  let { path, pinning }: { path: string; pinning: FieldPins } = $props();
  let pinned = $derived(pinning.pins.includes(path)),
    full = $derived(!pinned && pinning.pins.length >= pinning.limit);
</script>

<button
  type="button"
  class="metadata-pin"
  class:pinned
  aria-label={$t(pinned ? 'runPage.fields.unpinKey' : 'runPage.fields.pinKey', { key: path })}
  title={$t(
    pinned ? 'runPage.fields.unpin' : full ? 'runPage.fields.pinLimit' : 'runPage.fields.pin',
    { count: pinning.limit },
  )}
  aria-pressed={pinned}
  disabled={full}
  onclick={() => pinning.toggle(path)}
  >{#if pinned}<PinFilled size={16} />{:else}<Pin size={16} />{/if}</button
>
