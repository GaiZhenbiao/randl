import type { MediaTime } from './host';

// The media time a video shows, for extensions that draw per frame
// (docs/reference/panel-extensions.md). While playing, each presented frame reports its own
// media time through requestVideoFrameCallback (animation frames where it is missing); seeks,
// pauses and rate changes report the current time. timeupdate lags the presented frame, so it
// reports only when the frame callback cannot.
type Video = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: { mediaTime: number }) => void,
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};
export function mediaClock(media: Video, report: (time: MediaTime) => void) {
  let handle = 0,
    animation = 0;
  const send = (time: number) => report({ time, playing: !media.paused, rate: media.playbackRate });
  const current = () => send(media.currentTime);
  const presented = (_now: number, metadata: { mediaTime: number }) => {
    send(metadata.mediaTime);
    handle = media.requestVideoFrameCallback!(presented);
  };
  if (media.requestVideoFrameCallback) handle = media.requestVideoFrameCallback(presented);
  const tick = () => {
    current();
    animation = media.paused ? 0 : requestAnimationFrame(tick);
  };
  const play = () => {
    if (!media.requestVideoFrameCallback && !animation) animation = requestAnimationFrame(tick);
  };
  const update = () => {
    if (media.paused || !media.requestVideoFrameCallback) current();
  };
  const events: [string, () => void][] = [
    ['loadedmetadata', current],
    ['seeked', current],
    ['pause', current],
    ['ratechange', current],
    ['timeupdate', update],
    ['play', play],
  ];
  for (const [type, listener] of events) media.addEventListener(type, listener);
  return () => {
    if (handle) media.cancelVideoFrameCallback?.(handle);
    cancelAnimationFrame(animation);
    for (const [type, listener] of events) media.removeEventListener(type, listener);
  };
}
