<script lang="ts">
  // Placeholder for the Knowledge page (claims), written on the ui-knowledge branch; that
  // branch's file replaces this one when the branches merge. It takes the props App passes.
  import type { Plugin, Run } from './types';
  const props: {
    project: string;
    runs: Run[];
    plugins: Plugin[];
    dark: boolean;
    rail?: HTMLElement;
    narrow?: boolean;
    onRun: (run: Run, tab?: string) => void;
    onPage: (page: string, params?: Record<string, string>) => void;
  } = $props();
</script>

<div class="knowledge-page" data-project={props.project}></div>
