import { mount, unmount, type Component } from 'svelte';
import ChevronLeft from 'carbon-icons-svelte/lib/ChevronLeft.svelte';
import ChevronRight from 'carbon-icons-svelte/lib/ChevronRight.svelte';
import Download from 'carbon-icons-svelte/lib/Download.svelte';
import Play from 'carbon-icons-svelte/lib/Play.svelte';
import WarningAlt from 'carbon-icons-svelte/lib/WarningAlt.svelte';

// Carbon icons inside DOM built outside Svelte components; each returns its disposer.
function icon(component: Component<{ size?: number }>, target: HTMLElement, size = 20) {
  const instance = mount(component, { target, props: { size } });
  return () => void unmount(instance);
}
export const chevronIcon = (target: HTMLElement, next: boolean) =>
  icon((next ? ChevronRight : ChevronLeft) as unknown as Component<{ size?: number }>, target);
export const downloadIcon = (target: HTMLElement) =>
  icon(Download as unknown as Component<{ size?: number }>, target, 16);
export const playIcon = (target: HTMLElement) =>
  icon(Play as unknown as Component<{ size?: number }>, target);
export const warningIcon = (target: HTMLElement) =>
  icon(WarningAlt as unknown as Component<{ size?: number }>, target, 16);
