<script lang="ts">
  // A study named wherever another object belongs to one (a plan, a run, a claim): a small
  // interactive tag that opens the study on the Studies page (`?study=<id>`). A study that no
  // longer exists still shows its ID.
  import { Tag } from 'carbon-components-svelte';
  import Microscope from 'carbon-icons-svelte/lib/Microscope.svelte';
  let {
    id,
    title,
    onopen,
  }: {
    id: string;
    /** The study's title, when known; the ID otherwise. */
    title?: string | null;
    /** Opens the study; without it the chip is plain text. */
    onopen?: (id: string) => void;
  } = $props();
  let label = $derived(title || id);
</script>

{#if onopen}<Tag
    size="sm"
    type="purple"
    icon={Microscope}
    interactive
    class="study-chip"
    title={label}
    on:click={(event) => {
      event.stopPropagation();
      onopen(id);
    }}><span class="study-chip-text">{label}</span></Tag
  >{:else}<Tag size="sm" type="purple" icon={Microscope} class="study-chip" title={label}
    ><span class="study-chip-text">{label}</span></Tag
  >{/if}

<style>
  :global(.study-chip) {
    max-width: 16rem;
    margin: 0;
  }
  .study-chip-text {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
