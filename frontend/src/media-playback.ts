// Bounds the audio and video elements media panels keep, and plays one audio clip with sound
// at a time in the workspace; videos the viewer starts never pause each other. A panel
// attaches an element when the viewer activates a tile, or when an autoplaying video comes
// into view; the least recently used elements that are paused, or still autoplaying, are
// released back to their placeholders, so the newest autoplay wins. A video the viewer started,
// or an autoplaying one whose sound the viewer changed, is never released while it plays or
// is held, so the limits give way only to videos the viewer is watching. Media the panel or
// the workspace pauses (a tile leaving the view, the panel leaving the viewport, a hidden
// page) is held, and a video panel resumes its held videos when their tiles show again.
type Player = {
  owner: object;
  element: HTMLMediaElement;
  release: () => void;
  used: number;
  autoplay: boolean;
};
export const playbackLimits = { videoPerPanel: 6, video: 12, audioPerPanel: 24 };
const players = new Set<Player>();
const held = new WeakSet<HTMLMediaElement>();
let clock = 0;
// A full-screen element is never released, which would end full screen.
const releasable = (player: Player) =>
  player.element !== document.fullscreenElement &&
  (player.autoplay || (player.element.paused && !held.has(player.element)));
function evict(kind: 'VIDEO' | 'AUDIO', owner: object, keep: Player) {
  const list = () =>
    [...players]
      .filter((player) => player !== keep && player.element.tagName === kind && releasable(player))
      .sort((a, b) => a.used - b.used);
  const count = (mine: boolean) =>
    [...players].filter(
      (player) => player.element.tagName === kind && (!mine || player.owner === owner),
    ).length;
  const perPanel = kind === 'VIDEO' ? playbackLimits.videoPerPanel : playbackLimits.audioPerPanel;
  while (count(true) > perPanel) {
    const victim = list().find((player) => player.owner === owner);
    if (!victim) break;
    detach(victim.element);
  }
  while (kind === 'VIDEO' && count(false) > playbackLimits.video) {
    const victim = list()[0];
    if (!victim) break;
    detach(victim.element);
  }
}
// Audio with sound pauses other audio with sound.
function play(this: HTMLMediaElement) {
  if (!this.paused) held.delete(this);
  for (const player of players) if (player.element === this) player.used = ++clock;
  if (this.tagName !== 'AUDIO' || this.muted || this.paused) return;
  for (const player of players)
    if (player.element !== this && player.element.tagName === 'AUDIO' && !player.element.muted)
      player.element.pause();
}
/**
 * Registers an element a panel created; `release` restores the tile's placeholder. An
 * `autoplay` element may be released while it plays, until the viewer takes it over.
 */
export function attachPlayer(
  owner: object,
  element: HTMLMediaElement,
  release: () => void,
  autoplay = false,
) {
  const player = { owner, element, release, used: ++clock, autoplay };
  players.add(player);
  element.addEventListener('play', play);
  element.addEventListener('volumechange', play);
  evict(element.tagName as 'VIDEO' | 'AUDIO', owner, player);
}
/** Stops an element, frees its resource and gives the tile its placeholder back. */
export function detach(element: HTMLMediaElement) {
  for (const player of players)
    if (player.element === element) {
      players.delete(player);
      element.removeEventListener('play', play);
      element.removeEventListener('volumechange', play);
      element.pause();
      element.removeAttribute('src');
      element.load();
      player.release();
    }
}
/** The viewer used an autoplaying element's controls: it is theirs, kept like one they started. */
export function takeOver(element: HTMLMediaElement) {
  for (const player of players) if (player.element === element) player.autoplay = false;
}
/** Pauses playing media for the panel or the workspace, to resume it (see `heldBack`). */
export function hold(element: HTMLMediaElement) {
  if (element.paused) return;
  held.add(element);
  element.pause();
}
/** Whether the element is still autoplaying, not started or taken over by the viewer. */
export const autoplaying = (element: HTMLMediaElement) =>
  [...players].some((player) => player.element === element && player.autoplay);
/** Whether the panel or the workspace paused the element, rather than the viewer. */
export const heldBack = (element: HTMLMediaElement) => element.paused && held.has(element);
/** Holds a panel's media, for example when the panel leaves the viewport. */
export function holdPlayers(owner: object) {
  for (const player of players) if (player.owner === owner) hold(player.element);
}
/** Pauses a panel's media for good, for example when the viewer moves on in Coverflow. */
export function pausePlayers(owner: object) {
  for (const player of players) if (player.owner === owner) player.element.pause();
}
export function detachPlayers(owner: object) {
  for (const player of [...players]) if (player.owner === owner) detach(player.element);
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) for (const player of players) hold(player.element);
  });
