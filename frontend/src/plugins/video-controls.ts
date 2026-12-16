import { fullScreenIcon, playPauseIcon, soundIcon } from './icons';

// The dashboard's own controls for a video, in place of the browser's: every browser draws its
// controls in its own places (Chromium in a bar along the bottom, Safari with its sound control
// in the upper right), which a page can neither find nor reach through what it draws over the
// video, as a panel extension's surface that turns a view by dragging. These sit along the
// bottom of the video's box, above everything else in the item, the same in every browser, laid
// out as video sites lay theirs out, in the dashboard's theme color, with square buttons, rails
// and labels and round knobs:
// - a position bar across the player that thickens under the pointer, with what has played,
//   what is loaded and where the pointer is, a round handle and the time at the pointer;
// - play or pause; sound, with a volume slider that slides out beside it; the time; and full
//   screen (hidden while extensions draw on the item, as the browser's full screen shows the
//   bare video, which has the browser's own controls there);
// - labels over the buttons, and a round flash of play or pause in the middle when a click on
//   the picture or a key toggles it.
// They show while the video is paused, the pointer moves over the item or the controls hold
// the focus, and fade out a few seconds after the pointer rests while it plays. With the focus
// in them, Space or K plays and pauses, M mutes, Left and Right move 5 seconds and F goes full
// screen.
export type VideoControlsText = {
  label: string;
  play: string;
  pause: string;
  seek: string;
  mute: string;
  unmute: string;
  volume: string;
  fullScreen: string;
};

/** How long the controls stay after the pointer last moved over a playing video, in ms. */
const restDelay = 2500;
/** Seconds a key moves the position, and the share of the volume it changes. */
const seekStep = 5,
  volumeStep = 0.05;

function clock(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const whole = Math.floor(seconds),
    hours = Math.floor(whole / 3600),
    minutes = Math.floor((whole % 3600) / 60),
    rest = String(whole % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}
const clamp = (value: number, low = 0, high = 1) => Math.max(low, Math.min(high, value));
function part(className: string, parent?: HTMLElement) {
  const element = document.createElement('div');
  element.className = className;
  parent?.append(element);
  return element;
}

/**
 * Adds the controls for `video` to `box`, the element that frames it; `item` is the element
 * whose pointer movement shows them. `tabbable` false keeps them out of the tab order, as in a
 * grid whose tile takes the keys. Returns the disposer, which removes them.
 */
export function videoControls(
  video: HTMLVideoElement,
  box: HTMLElement,
  item: HTMLElement,
  text: VideoControlsText,
  tabbable = true,
) {
  video.controls = false;
  const bar = part('media-controls'),
    bezel = part('media-controls-bezel', box),
    // The position bar: its rail, what is loaded, where the pointer is, what has played, the
    // handle and the time at the pointer.
    seek = part('media-controls-progress', bar),
    rail = part('media-controls-rail', seek),
    loaded = part('media-controls-loaded', rail),
    hovered = part('media-controls-hovered', rail),
    played = part('media-controls-played', rail),
    handle = part('media-controls-handle', seek),
    preview = part('media-controls-preview', seek),
    row = part('media-controls-row', bar),
    play = document.createElement('button'),
    soundGroup = part('media-controls-sound-group'),
    sound = document.createElement('button'),
    volume = part('media-controls-volume', soundGroup),
    volumeRail = part('media-controls-volume-rail', volume),
    volumeLevel = part('media-controls-volume-level', volumeRail),
    volumeHandle = part('media-controls-volume-handle', volumeRail),
    time = document.createElement('span'),
    spacer = part('media-controls-spacer'),
    full = document.createElement('button');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', text.label);
  for (const [button, name] of [
    [play, 'play'],
    [sound, 'sound'],
    [full, 'full-screen'],
  ] as const) {
    button.type = 'button';
    button.className = 'media-controls-button media-controls-' + name;
  }
  soundGroup.prepend(sound);
  time.className = 'media-controls-time';
  for (const [slider, name] of [
    [seek, text.seek],
    [volume, text.volume],
  ] as const) {
    slider.setAttribute('role', 'slider');
    slider.setAttribute('aria-label', name);
    slider.setAttribute('aria-valuemin', '0');
  }
  volume.setAttribute('aria-valuemax', '100');
  label(full, text.fullScreen);
  row.append(play, soundGroup, time, spacer, full);
  bezel.setAttribute('aria-hidden', 'true');
  box.append(bar);
  for (const control of [play, sound, full, seek, volume]) control.tabIndex = tabbable ? 0 : -1;

  function label(button: HTMLElement, name: string) {
    button.setAttribute('aria-label', name);
    button.dataset.tooltip = name;
  }
  // Icons follow the video's state.
  const icons = new Map<HTMLElement, () => void>();
  const setIcon = (target: HTMLElement, draw: (target: HTMLElement) => () => void) => {
    icons.get(target)?.();
    target.replaceChildren();
    icons.set(target, draw(target));
  };
  setIcon(full, fullScreenIcon);

  // The position: what has played, what is loaded, and the time.
  const duration = () => (Number.isFinite(video.duration) ? video.duration : 0);
  let scrubbing: number | undefined;
  function progress() {
    const length = duration(),
      at = scrubbing ?? video.currentTime,
      share = length ? clamp(at / length) : 0;
    played.style.transform = `scaleX(${share})`;
    handle.style.left = share * 100 + '%';
    let end = 0;
    for (let index = 0; index < video.buffered.length; index++)
      if (video.buffered.start(index) <= video.currentTime + 0.5)
        end = Math.max(end, video.buffered.end(index));
    loaded.style.transform = `scaleX(${length ? clamp(end / length) : 0})`;
    time.textContent = `${clock(at)} / ${clock(length)}`;
    seek.setAttribute('aria-valuemax', String(Math.round(length)));
    seek.setAttribute('aria-valuenow', String(Math.round(at)));
    seek.setAttribute('aria-valuetext', `${clock(at)} / ${clock(length)}`);
  }
  // While shown and playing, the position moves every frame rather than with timeupdate.
  let frame = 0;
  function follow() {
    cancelAnimationFrame(frame);
    if (video.paused || !bar.classList.contains('media-controls-shown')) return;
    const step = () => {
      progress();
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  }

  // Shown while paused, while the pointer moves over the item, or while they hold the focus.
  let rest = 0,
    over = false;
  function show() {
    const was = bar.classList.contains('media-controls-shown');
    bar.classList.add('media-controls-shown');
    clearTimeout(rest);
    rest = window.setTimeout(hide, restDelay);
    if (!was) follow();
  }
  function hide() {
    if (video.paused || scrubbing !== undefined || bar.contains(document.activeElement)) return;
    bar.classList.remove('media-controls-shown');
    cancelAnimationFrame(frame);
  }
  const leave = () => {
    clearTimeout(rest);
    rest = window.setTimeout(hide, 400);
  };

  // Play state, sound and volume.
  let playing: boolean | undefined, silent: boolean | undefined;
  function state() {
    if (playing !== !video.paused) {
      playing = !video.paused;
      setIcon(play, (target) => playPauseIcon(target, !!playing));
      label(play, playing ? text.pause : text.play);
    }
    const quiet = video.muted || video.volume === 0;
    if (silent !== quiet) {
      silent = quiet;
      setIcon(sound, (target) => soundIcon(target, !!silent));
      label(sound, silent ? text.unmute : text.mute);
    }
    const level = video.muted ? 0 : video.volume;
    volumeLevel.style.transform = `scaleX(${level})`;
    volumeHandle.style.left = level * 100 + '%';
    volume.setAttribute('aria-valuenow', String(Math.round(level * 100)));
    // A paused video shows the controls; one that starts playing, as autoplay does, only while
    // the pointer or the focus is on the item.
    if (video.paused || over || bar.contains(document.activeElement)) show();
    else leave();
    follow();
  }

  // The flash in the middle when the viewer toggles playing from the picture or a key: the
  // state it is in now, pause once paused.
  function flash() {
    setIcon(bezel, (target) => playPauseIcon(target, video.paused));
    bezel.classList.remove('media-controls-bezel-on');
    void bezel.offsetWidth;
    bezel.classList.add('media-controls-bezel-on');
  }
  const toggle = () => (video.paused ? void video.play().catch(() => {}) : video.pause());
  play.onclick = toggle;
  // A click on the picture plays or pauses, as on the browser's own controls; a tap only shows
  // the controls.
  let touch = false;
  const down = (event: PointerEvent) => {
    touch = event.pointerType === 'touch';
    over = true;
    show();
  };
  const moved = () => {
    over = true;
    show();
  };
  const picture = (event: MouseEvent) => {
    if (event.target !== video || touch) return;
    toggle();
    flash();
  };

  // The position bar: hovering shows the time at the pointer, dragging scrubs.
  const at = (event: PointerEvent) => {
    const bounds = rail.getBoundingClientRect();
    return clamp((event.clientX - bounds.left) / bounds.width);
  };
  function point(event: PointerEvent) {
    const share = at(event),
      width = seek.clientWidth;
    hovered.style.transform = `scaleX(${share})`;
    preview.textContent = clock(share * duration());
    // The time stays within the bar.
    const half = preview.offsetWidth / 2;
    preview.style.left = clamp(share * width, half, width - half) + 'px';
    seek.classList.add('media-controls-pointing');
  }
  // Scrubbing shows nearby frames quickly where the browser can, then the exact one on release.
  function seekTo(seconds: number) {
    const fast = (video as HTMLVideoElement & { fastSeek?: (time: number) => void }).fastSeek;
    if (fast) fast.call(video, seconds);
    else video.currentTime = seconds;
  }
  seek.onpointermove = (event) => {
    point(event);
    if (scrubbing === undefined) return;
    scrubbing = at(event) * duration();
    seekTo(scrubbing);
    progress();
  };
  seek.onpointerdown = (event) => {
    if (event.button !== 0) return;
    seek.setPointerCapture(event.pointerId);
    seek.classList.add('media-controls-scrubbing');
    scrubbing = at(event) * duration();
    seekTo(scrubbing);
    point(event);
    progress();
  };
  const release = () => {
    if (scrubbing === undefined) return;
    video.currentTime = scrubbing;
    scrubbing = undefined;
    seek.classList.remove('media-controls-scrubbing');
    progress();
  };
  seek.onpointerup = release;
  seek.onpointercancel = release;
  seek.onpointerleave = () => {
    if (scrubbing === undefined) seek.classList.remove('media-controls-pointing');
  };

  // Sound: a choice the panel keeps for its other videos.
  sound.onclick = () => {
    const on = video.muted || video.volume === 0;
    if (on && video.volume === 0) video.volume = 1;
    video.muted = !on;
  };
  function setVolume(level: number) {
    level = clamp(level);
    if (level > 0) video.volume = level;
    video.muted = level === 0;
  }
  const volumeAt = (event: PointerEvent) =>
    (event.clientX - volumeRail.getBoundingClientRect().left) / volumeRail.offsetWidth;
  let adjusting = false;
  volume.onpointerdown = (event) => {
    if (event.button !== 0) return;
    volume.setPointerCapture(event.pointerId);
    adjusting = true;
    volume.classList.add('media-controls-adjusting');
    setVolume(volumeAt(event));
  };
  volume.onpointermove = (event) => {
    if (adjusting) setVolume(volumeAt(event));
  };
  volume.onpointerup = volume.onpointercancel = () => {
    adjusting = false;
    volume.classList.remove('media-controls-adjusting');
  };

  // The browser's full screen shows the bare video, with the browser's own controls.
  full.onclick = () => {
    const element = video as HTMLVideoElement & { webkitEnterFullscreen?: () => void };
    if (element.requestFullscreen) void element.requestFullscreen().catch(() => {});
    else element.webkitEnterFullscreen?.();
  };
  const fullscreen = () => {
    video.controls = document.fullscreenElement === video;
  };
  const webkitBegin = () => (video.controls = true),
    webkitEnd = () => (video.controls = false);

  // Keys while the controls hold the focus.
  const keys = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase(),
      onButton = (event.target as HTMLElement).tagName === 'BUTTON';
    if ((key === ' ' && !onButton) || key === 'k') {
      toggle();
      flash();
    } else if (key === 'm') sound.click();
    else if (key === 'f' && getComputedStyle(full).display !== 'none') full.click();
    else if (event.target === volume && (key === 'arrowleft' || key === 'arrowright'))
      setVolume(
        (video.muted ? 0 : video.volume) + (key === 'arrowright' ? volumeStep : -volumeStep),
      );
    else if (key === 'arrowleft' || key === 'arrowright')
      video.currentTime = clamp(
        video.currentTime + (key === 'arrowright' ? seekStep : -seekStep),
        0,
        duration(),
      );
    else if (key === 'home' && event.target === seek) video.currentTime = 0;
    else if (key === 'end' && event.target === seek) video.currentTime = duration();
    else return;
    event.preventDefault();
    event.stopPropagation();
    show();
  };
  const away = () => {
    over = false;
    leave();
  };

  const events: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [
    [video, 'play', state],
    [video, 'pause', state],
    [video, 'ended', state],
    [video, 'volumechange', state],
    [video, 'timeupdate', progress],
    [video, 'progress', progress],
    [video, 'durationchange', progress],
    [video, 'loadedmetadata', progress],
    [video, 'seeked', progress],
    [video, 'click', picture as EventListener],
    [video, 'webkitbeginfullscreen', webkitBegin],
    [video, 'webkitendfullscreen', webkitEnd],
    [document, 'fullscreenchange', fullscreen],
    [item, 'pointermove', moved, { capture: true, passive: true }],
    [item, 'pointerdown', down as EventListener, { capture: true, passive: true }],
    [item, 'pointerleave', away],
    [bar, 'focusin', show],
    [bar, 'focusout', leave],
    [bar, 'keydown', keys as EventListener],
  ];
  for (const [target, type, listener, options] of events)
    target.addEventListener(type, listener, options);
  state();
  progress();
  return () => {
    clearTimeout(rest);
    cancelAnimationFrame(frame);
    for (const [target, type, listener, options] of events)
      target.removeEventListener(type, listener, options);
    for (const dispose of icons.values()) dispose();
    bar.remove();
    bezel.remove();
  };
}
