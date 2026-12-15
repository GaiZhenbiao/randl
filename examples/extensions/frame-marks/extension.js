// A panel extension (docs/reference/panel-extensions.md) that shows synthetic per-frame values,
// and uses every part of the extension API:
// - over a media item, only a marker that moves along the top, so the picture stays clear;
// - in its slot, a line of all values with a cursor at the frame shown, and the frame and its
//   value in a label over the line's corner;
// - at any panel's plot area (the `panel` point), the number of series and their names in its
//   slot;
// - its layout requests: with the `left` option the item shows only the left half of its
//   picture with crisp pixels, and with the `strip` option off its slot is given back;
// - with the `invert` option, the picture itself with inverted colors, drawn from the item's
//   media into the `picture` layer under the content while the host hides the media's own
//   picture, so a video's controls stay over it.
// Companion data, format 1: {"fps": 30, "values": [number or null, one per frame]}.
export function extend({ point, element, slots, picture }) {
  const slot = slots.strip;
  const shade = document.createElement('canvas'),
    overlay = document.createElement('canvas'),
    strip = slot && document.createElement('canvas'),
    label = slot && document.createElement('div');
  shade.style.cssText = overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
  picture.append(shade);
  element.append(overlay);
  if (strip) {
    strip.style.cssText = 'display:block;width:100%;height:100%';
    label.style.cssText =
      'position:absolute;left:0;top:0;padding:2px 6px;font:12px "IBM Plex Sans", sans-serif';
    slot.append(strip, label);
  }
  const names = document.createElement('div');
  names.style.cssText = 'font:12px sans-serif;padding:4px';
  let context,
    time = 0;
  const frameOf = (data) =>
    Math.max(0, Math.min(data.values.length - 1, Math.floor(time * data.fps + 1e-4)));
  function size(canvas, width, height, ratio) {
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    const draw = canvas.getContext('2d');
    draw.setTransform(ratio, 0, 0, ratio, 0, 0);
    return draw;
  }
  // The picture with inverted colors, while the host hides the media's own picture.
  function invert() {
    const { geometry, media, item, options } = context;
    if (!geometry.pictureReplaced || !media) {
      shade.width = shade.height = 0;
      return;
    }
    const draw = size(shade, geometry.width, geometry.height, geometry.devicePixelRatio),
      natural =
        media instanceof HTMLVideoElement
          ? [media.videoWidth, media.videoHeight]
          : [media.naturalWidth, media.naturalHeight];
    if (!natural[0] || !natural[1]) return;
    // A crop is in the item's pixels, and a poster may be smaller than the video.
    const basis = item?.width && item?.height ? [item.width, item.height] : natural,
      crop = geometry.crop || [0, 0, basis[0], basis[1]],
      [sx, sy] = [natural[0] / basis[0], natural[1] / basis[1]],
      box = geometry.picture;
    draw.imageSmoothingEnabled = !options.left;
    draw.drawImage(
      media,
      crop[0] * sx,
      crop[1] * sy,
      crop[2] * sx,
      crop[3] * sy,
      box.left,
      box.top,
      box.width,
      box.height,
    );
    draw.globalCompositeOperation = 'difference';
    draw.fillStyle = '#ffffff';
    draw.fillRect(box.left, box.top, box.width, box.height);
  }
  function render() {
    if (!context) return;
    invert();
    const { geometry, options, localize, data, chart, dark } = context,
      ratio = geometry.devicePixelRatio,
      draw = size(overlay, geometry.width, geometry.height, ratio),
      { picture } = geometry;
    if (point === 'panel') {
      const count = chart?.series?.length || 0;
      // Its text goes in the slot, off the plot.
      if (slot) {
        names.style.color = dark ? '#f4f4f4' : '#161616';
        names.replaceChildren(
          Object.assign(document.createElement('div'), {
            textContent: localize('panel.series', { count }),
          }),
          Object.assign(document.createElement('div'), {
            textContent: (chart?.series || []).map((series) => series.name).join(', '),
          }),
        );
        slot.replaceChildren(names);
      }
      element.dataset.series = String(count);
      return;
    }
    if (!data || !Array.isArray(data.values) || !(data.fps > 0)) return;
    const frame = frameOf(data),
      value = data.values[frame];
    element.dataset.frame = String(frame);
    const x = picture.left + (picture.width * (frame + 0.5)) / data.values.length,
      y = picture.top + 10;
    draw.strokeStyle = options.color;
    draw.fillStyle = options.color;
    draw.lineWidth = 2;
    draw.beginPath();
    draw.arc(x, y, 5, 0, 2 * Math.PI);
    if (options.marker === 'ring') draw.stroke();
    else draw.fill();
    if (!strip) return;
    const width = slot.clientWidth,
      height = slot.clientHeight,
      line = size(strip, width, height, ratio),
      finite = data.values.filter((item) => typeof item === 'number'),
      low = Math.min(...finite),
      high = Math.max(...finite),
      span = high - low || 1;
    line.strokeStyle = dark ? '#c6c6c6' : '#525252';
    line.lineWidth = 1;
    line.beginPath();
    data.values.forEach((item, index) => {
      if (typeof item !== 'number') return;
      const px = (width * (index + 0.5)) / data.values.length,
        py = height - 4 - ((item - low) / span) * (height - 8);
      index ? line.lineTo(px, py) : line.moveTo(px, py);
    });
    line.stroke();
    line.strokeStyle = options.color;
    line.beginPath();
    line.moveTo(x - picture.left, 0);
    line.lineTo(x - picture.left, height);
    line.stroke();
    label.style.background = dark ? '#262626' : '#f4f4f4';
    label.style.color = dark ? '#f4f4f4' : '#161616';
    label.textContent = localize('strip.frame', { frame, value: value == null ? '–' : value });
  }
  return {
    update(next) {
      context = next;
      // The layout this item needs: its left half alone when asked, scaled up with crisp
      // pixels, and the strip only while it is on (size 0 gives the slot back).
      const { item, options } = next,
        size = item?.width && item?.height ? [item.width, item.height] : null;
      next.layout({
        crop: options.left && size ? [0, 0, size[0] / 2, size[1]] : null,
        pixelated: !!options.left,
        replacePicture: !!options.invert,
        slots: { strip: options.strip ? 0.25 : 0 },
      });
      // A poster or a video still loading is drawn once it shows a picture.
      const { media } = next;
      if (media instanceof HTMLImageElement && !media.complete)
        media.addEventListener('load', render, { once: true });
      else if (media instanceof HTMLVideoElement && media.readyState < 2)
        media.addEventListener('loadeddata', render, { once: true });
      render();
    },
    time(media) {
      time = media.time;
      render();
    },
    resize() {
      render();
    },
    destroy() {
      element.replaceChildren();
      picture.replaceChildren();
      slot?.replaceChildren();
    },
  };
}
