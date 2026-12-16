# Panel extensions

A panel extension adds content to panels without changing them: it draws over a panel's
content, may draw a media item's picture in place of the media's own, and fills slots beside
it. Every panel can be extended, built-in and custom alike. A run's media can carry companion
data that names the extension that displays it, so a producer reports only raw data, and the
extension, which is installed and updated on its own, decides how it looks. Viewers turn each
extension on or off per panel, move its slots, and set its options in the panel's settings.

An extension is a [panel plugin](panel-api.md) of a second kind: the same folder layout,
installation, revisions, updates, catalogs, option descriptors and trust rule. The
[frame-marks example](../../examples/extensions/frame-marks/) uses every part of this page.

## Manifest

```json
{
  "id": "frame-marks",
  "kind": "extension",
  "name": "Frame marks",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": "extension.js",
  "extends": [
    { "panels": ["image", "video"], "point": "media.item" },
    { "panels": ["*"], "point": "panel" }
  ],
  "formats": [1],
  "slots": [{ "name": "strip", "edge": "bottom", "size": 0.25, "label": "slots.strip" }],
  "settings": { "options": [] },
  "locales": { "en": "locales/en.json" }
}
```

| Field      | Rule                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kind`     | `extension`. Panels have `panel`, the default.                                                                                                                                                                                                                                                                                                                                             |
| `extends`  | Required. 1–16 targets `{panels, point}`: `panels` lists panel plugin IDs, built-in or installed, or `"*"` for every panel; `point` names an [extension point](#extension-points).                                                                                                                                                                                                         |
| `formats`  | Optional. 1–32 distinct positive integers: the companion data formats the extension reads. Without it, the extension shows only where viewers turn it on.                                                                                                                                                                                                                                  |
| `slots`    | Optional. 1–4 slots beside the content, each `{name, edge, size, label?}`: a distinct `name` (a lowercase letter, then up to 31 letters or digits), the `edge` it proposes (`top`, `bottom`, `left`, `right`), its size as a share of the content's height (top, bottom) or width (left, right), above 0, at most 4, and a `label` message key of the extension's catalogs for the editor. |
| `peek`     | Optional. `false` keeps the extension out of Coverflow's neighbouring items.                                                                                                                                                                                                                                                                                                               |
| `settings` | `options` only, with the descriptors of [Option descriptors](panel-api.md#option-descriptors). An extension has no `common` capabilities, and all its options show in the panel editor's **Extensions** tab in their listed order, so their `tab` and `after` are not used.                                                                                                                |

An extension has no `dataKind`, `metricTypes`, `metricSelection`, `renderer`,
`recordTransform` or `extensionPoints`, and a panel has no `extends`, `formats`, `slots` or
`peek`; the install refuses either. Extensions never appear in the panel type list or in
automatic panels, and `panel_add` and `panel_update` refuse an extension as a panel's plugin
with `PLUGIN_NOT_PANEL`. `plugins_list` reports each plugin's `kind`.

## Module

The entry module exports `extend`, called once for each place the extension shows: each item
of a panel for an item point, and each panel for the `panel` point.

```js
export function extend({ point, element, slots, picture, apiVersion }) {
  return {
    update(context) {}, // the item's data, options, geometry, theme and language
    time(media) {}, // optional: {time, playing, rate} of a video item
    resize() {},
    destroy() {},
  };
}
```

| Argument     | Meaning                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `point`      | The extension point.                                                                                                                                                                                               |
| `element`    | A layer over the content, `position: absolute` over its box. Pointer events pass through it to the content below.                                                                                                  |
| `picture`    | A layer under the content, over the same box as `element`. It shows where the content is transparent, which at an item is where the host hides the media's picture ([`replacePicture`](#cropping-and-slot-sizes)). |
| `slots`      | The element of each slot beside the content, by slot name; empty without `slots` in the manifest.                                                                                                                  |
| `apiVersion` | `1`.                                                                                                                                                                                                               |

`update(context)` is called when the extension mounts, and again when its data, options,
the panel's settings, the theme, the language or the layout change:

| Property                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `point`                                   | The extension point.                                                                                                                                                                                                                                                                                                                                                                           |
| `use`                                     | `panel`, `tile` (a grid item), `stage` (Coverflow's current item and Quick Look) or `peek` (a Coverflow neighbour).                                                                                                                                                                                                                                                                            |
| `item`                                    | For item points, the item: `run`, `runName`, `metric`, `step`, `path`, `sha256`, and the logged `width` and `height` when known. `null` at the `panel` point.                                                                                                                                                                                                                                  |
| `data`                                    | The extension's `data` from the item's companion data, or `null` when the item has none for it.                                                                                                                                                                                                                                                                                                |
| `chart`                                   | At the `panel` point, the panel's data response ([Data shapes](panel-api.md#data-shapes)); otherwise `null`.                                                                                                                                                                                                                                                                                   |
| `panel`                                   | `{id, plugin, title}`.                                                                                                                                                                                                                                                                                                                                                                         |
| `options`                                 | The extension's options, resolved through the workspace, section and panel layers and defaulted.                                                                                                                                                                                                                                                                                               |
| `geometry`                                | `{width, height, picture, crop, pictureReplaced, devicePixelRatio}`: the layer's size in CSS pixels; `picture`, the box the content's picture fills inside it after letterboxing; `crop`, the part of the picture shown there while a crop applies, else null; and `pictureReplaced`, true while the host hides the media's own picture, so what the `picture` layers draw shows in its place. |
| `dark`, `locale`, `translate`, `localize` | As in a panel's [update context](panel-api.md#update-context); `localize` reads the extension's catalogs.                                                                                                                                                                                                                                                                                      |
| `theme`                                   | randl's design tokens resolved for the current theme; see [Theme and text](#theme-and-text).                                                                                                                                                                                                                                                                                                   |
| `media`                                   | The element that shows the item: its `<video>` while it plays, else its image or the video's poster image, or null. Draw from it (for example with `drawImage`); do not change it.                                                                                                                                                                                                             |
| `layout(request)`                         | Asks for a different layout of this item; see [Cropping and slot sizes](#cropping-and-slot-sizes).                                                                                                                                                                                                                                                                                             |

`time(media)` is called on every frame a video presents while it plays (its
`requestVideoFrameCallback` media time), and after seeks, pauses and playback rate changes.
`time` is in seconds of media time; the extension maps it to its own frames, usually
`floor(time * fps)`. A video item that is not playing has time 0, except while it is composed
for download (below). Keep `time` cheap: it runs on
every frame.

A video item downloaded as shown ([Media](../guides/workspace.md#media)) is composed by a site of
its own at the tile's size: its `media` is an image that shows each decoded frame in turn,
`geometry.devicePixelRatio` is the composition's scale, which usually exceeds the display's, and `time`
reports each frame's middle while it is paused. After each `time` call the host copies the
layer and slots as they are then: it draws canvases and images straight into the picture at
their boxes, and copies HTML and inline SVG with their computed styles between them. The copy
stacks them in document order whatever their positioning and `z-index`: the `picture` layers,
then the content, whose media draws nothing while its picture is replaced, then `element` and
the slots. Within a layer, put what shows over a canvas after it in the document, in an element
of its own. A canvas or image that it or an ancestor transforms, fades, filters, masks or blends, or that has rounded corners or sits in
an ancestor that clips with rounded corners, is copied as an image with the HTML instead. Draw
every frame within `time`, and size canvases from `geometry.devicePixelRatio` rather than the
window's; pseudo-elements, transitions, CSS animations and content drawn later are not in the
copy.

`resize()` is called when the layer's size changes; `update` follows with the new `geometry`, and also follows a change of a slot's size alone.
`destroy()` releases what the extension made; the host then removes `element`, `picture` and
the slots.
An exception in any method is caught and named in the item's extension status; the content and
other extensions keep working, and a failed extension's `replacePicture` no longer applies, so the
media shows its own picture again. Draw for the displayed size: a canvas sized to `geometry` times
`devicePixelRatio` keeps strokes sharp.

### Cropping and slot sizes

`context.layout({crop, slots, pixelated, replacePicture})` changes how the host lays out this
item:

- `crop: [x, y, width, height]`, in the item's pixels (its `width` and `height`, else the
  picture's own), shows only that part of the picture
  in the content box, as when a video is an atlas of panels and one of them is the picture. The
  host crops the media element itself with `object-view-box`, so the video keeps its events,
  playback and time; the item's aspect follows the crop. `geometry.crop` then
  holds it, and `picture` is the box the crop fills. Browsers without `object-view-box` show the
  whole picture, and `geometry.crop` stays null, so an extension can tell. The first extension
  that asks for a crop at an item gets it; `null` removes it.
- `slots: {name: size}` gives this item's slots sizes of their own, as shares like the
  manifest's. A size of 0 gives the slot back, for example while every element it holds is
  switched off.
- `pixelated: true` scales the item's picture up with crisp pixels instead of smoothing them,
  for media logged at native sensor resolution: the host sets `image-rendering: pixelated` on
  its video, image or poster. Chromium keeps the pixels square on a playing and a paused video
  and on the poster; browsers that ignore the property for video smooth it as usual. An
  extension that copies the picture onto a canvas turns off the canvas's image smoothing itself
  (`imageSmoothingEnabled = false`).
- `replacePicture: true` hides the media's own picture so the extension draws the picture in its
  `picture` layer instead, as a perspective view of a panorama, an undistorted lens or a false
  colour view. The host places the picture of the item's video, image or poster far outside its
  box (`object-position`), and clears the content's own background, such as an image's
  checkerboard. The element stays with its events, playback and time, and the video's controls
  and play button show over the `picture` layer and keep working. `context.media` still
  draws the whole frame with `drawImage`, which ignores `object-position` and `object-view-box`.
  `geometry.pictureReplaced` is true while any extension at the item asks for it and the item
  has a picture to hide; the host's `panel` point never hides one. A crop still sets the item's
  aspect and `geometry.picture`, so an extension can keep the picture box's shape while it draws
  the picture.

The host lays the item out again, reports its new aspect to the panel, which sizes its tile
again, and calls `update`. A request equal to the last one changes nothing, so an extension can
make it from every `update`.

### Pointer events

`element` and `picture` pass pointer events through, but an element an extension adds inside
`element` with `pointer-events: auto` receives them, as a surface that turns a view by dragging.
Such a surface may cover the whole item: a video has the dashboard's own controls (a position
bar above a row of play or pause, sound and volume, the time and full screen, about 60 CSS
pixels tall, less in small tiles) along the bottom of its box, above everything extensions add,
in place of the browser's own, which every browser draws in places of its own that a page can
neither find nor reach through a surface. The bar shows while the video is
paused, while the pointer moves over the item, its surface included, or while the bar holds the
focus, and fades out a few seconds after the pointer rests on a playing video; hidden, it takes
no pointer events. Before the video starts, its play button is in the item's lower left corner,
above the extensions' layers too. A surface takes wheel events only with a modifier or a
trackpad pinch (`ctrlKey` on the wheel event), so the page keeps scrolling under the pointer.

### Theme and text

`element`, `picture` and the slots are ordinary elements of the dashboard's document, so an
extension can draw with HTML and CSS as well as canvases: several layers of its own inside
`element`, and text as elements, which stays crisp at every size and zoom, selectable and readable by assistive
technology. `context.theme` gives randl's design language as values, and a new theme or language
calls `update` again:

| `theme.` | Contents                                                                                                                                                                                                                    |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dark`   | True in the dark theme.                                                                                                                                                                                                     |
| `font`   | `sans` and `mono`: the IBM Plex families the dashboard ships, as CSS `font-family` values.                                                                                                                                  |
| `type`   | `label`, `body`, `code` and `heading` of Carbon's productive type scale: `{size, lineHeight, weight, letterSpacing}` in CSS pixels.                                                                                         |
| `color`  | `background`, `layer`, `layerAlt`, `border`, `borderStrong`, `text`, `textSecondary`, `textInverse`, `interactive`, `focus`, `error`, `success`, `warning`, `info`, `overlay`: the current values of randl's colour tokens. |

Keep the picture for the data it shows. Draw over it only marks that belong at a place in the
picture, and put titles, readouts, legends and scales in slots, which stay off the media. In
slots, separate values by layout and label them with Carbon icons (the dashboard's own icon set,
from `@carbon/icons`) or short labels rather than with separator characters. Text and marks
follow the dashboard's rules: text contrasts at least 4.5:1 with what is behind it, and marks
3:1. Marks over a picture, whose colours vary, need a halo or outline, and meaning never rests
on colour alone. Labels use `type.label`, readouts the mono family so digits keep their width.

## Extension points

| Point                | Where                                       | Defined by                                         |
| -------------------- | ------------------------------------------- | -------------------------------------------------- |
| `panel`              | A panel's plot area, for every panel        | The host                                           |
| `media.item`         | Each file of an image, video or audio panel | The built-in media panels, through the API below   |
| `<plugin id>.<name>` | Whatever a custom panel mounts there        | A panel plugin listing `name` in `extensionPoints` |

At the `panel` point the extension draws over the panel's plot area and its slot takes room
from it; in a grid or Coverflow of chart cells it covers the whole cell area. The panel's
renderer is resized to what the slots leave.

`media.item` places each file in its tile, with the slots of the extensions on there around it,
in every layout:

- **Grid**: a tile's height includes its slots, so the grid sizes every tile before mounting it.
  Extensions mount with their tiles and unmount when the grid releases them; a playing tile
  that moves to another cell keeps them.
- **Coverflow and Quick Look**: the current item's extensions are live (`use: 'stage'`). The
  neighbours, under 3D transforms, get instances with `use: 'peek'` at time 0, unless the
  manifest says `peek: false`.
- **Videos**: the item's media time drives `time`. While extensions show over a video its
  controls have no full-screen button, because the browser's full screen shows the bare video
  element; the panel's full screen and Quick Look show both.
- **Images**: `geometry.picture` follows the image's own size, letterboxed or, with the image
  panel's **Fill** option in the grid, covering the box and cropped; there is no `time`.

### A custom panel's own points

A panel lists its points in its manifest, `"extensionPoints": ["row"]`, and mounts them through
the `extensions` argument of `create`:

```js
export function create({ element, extensions }) {
  // For each item the panel shows: a container it lays out, and the panel's own content in it.
  const site = extensions.mount('my-panel.row', { container, content, item: { run: id } });
  // site.status: a warning icon listing why extensions do not show, when asked for with status: true
  // site.setPicture(width, height, fit): the content's picture size and object-fit
  // site.time({time, playing, rate}): a time-based item's media time
  // site.setPixelRatio(ratio): the ratio extensions draw at instead of the display's; undefined resets it
  // site.nativeScale(): the item's pixels per CSS pixel of the picture shown
  // await site.settle(signal): until the extensions have loaded and their layout holds
  // site.destroy()
  return {
    update() {},
    resize() {},
    destroy() {
      site.destroy();
    },
  };
}
```

| `extensions.`                      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `has(point)`                       | Whether any enabled extension targets this panel at the point.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `aspect(point, aspect, declared?)` | The aspect of content of `aspect` together with the slots of the extensions on at an item, for sizing items before mounting them. `declared` maps extension IDs to formats, as a companion announces them.                                                                                                                                                                                                                                                                                                                                                                                        |
| `mount(point, options)`            | Mounts a site. `options`: `container` (laid out by the site), `content` (the panel's own element inside it), `item`, `companion` (an announced companion with its `url`), `use`, `status` (whether the site keeps a status element for the panel to place), `onActive(active)`, called when extensions start or stop showing there, and `onAspect(aspect)`, called when crops and slot sizes give the item an aspect of its own (undefined when they no longer do). The site's `setPicture(width, height, fit)` and `setMedia(element)` tell it the picture's size and the element that shows it. |
| `onChange(callback)`               | Calls back when the panel's extension choices or placements change, as items' sizes may; returns the function that stops it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

The site places `content` and the slots inside `container`, which should have a size of its own
and `position: relative`; while extensions show, it puts the `picture` layers' element first in
`container`, before `content`, and the `element` layers' element last. `mount` takes `media.item` and the panel's own points; the `panel`
point belongs to the host. The built-in media panels use this same API for `media.item`.

## Showing, hiding and placing

Whether an extension shows at an item:

| The item's data                                         | Panel setting `extensions[id]` | Shows                                                    |
| ------------------------------------------------------- | ------------------------------ | -------------------------------------------------------- |
| declares it, in a format it reads                       | absent or `true`               | yes, with its data                                       |
| declares it                                             | `false`                        | no                                                       |
| declares it; not installed, disabled, or another format | absent or `true`               | no; the item's status names the extension and the format |
| does not declare it                                     | `true`                         | yes, with `data: null`                                   |
| does not declare it                                     | absent or `false`              | no                                                       |

Two host settings hold the viewer's choices, in plot settings at the workspace, section and
panel layers like every [host setting](panel-api.md#host-settings):

```json
"extensions": { "frame-marks": true },
"extensionPlacement": { "frame-marks/strip": "right" }
```

- `extensions`: extension ID to `true` (on, also without data), `false` (off), or `null`
  (shown where the data asks for it, over an inherited choice; the same as absent otherwise).
- `extensionPlacement`: `<extension id>/<slot name>` to the edge that slot takes instead of the
  manifest's.
- Both cascade by key: a layer sets some extensions or slots and inherits the others.
- Extension options: `options[<extension id>][<key>]`, checked against the extension's
  descriptors on every view write like a panel's options.

Extensions are chosen in panel settings only. The panel editor's **Extensions** tab lists each
extension that applies to the panel: **Show** (when the data asks for it, always, never), the
position of each slot, and its options; section and workspace settings list the extensions of
their panels. Items carry no extension controls. When an item's data asks for an extension that
cannot show, or its companion data cannot be read, a small warning icon on its caption line
lists why in its tooltip; an extension the panel turned off is not a notice. A media item that
extensions draw has no caption line, and its name stays in the tile's accessible name; its tile
gives that space back, and the warning icon, when it shows, sits in the item's upper right
corner. Its play button, before the video starts, is a small round one in the lower left corner.

## Companion data

A media file can have one companion data file: the media path with its extension replaced by
`.randl.json` (`media/videos/clip_30_ab12.mp4` → `media/videos/clip_30_ab12.randl.json`).
Each file of a logged list has its own.

```json
{
  "schema": "randl.companion",
  "version": 1,
  "extensions": {
    "frame-marks": { "format": 1, "data": { "fps": 30, "values": [0.1, 0.2] } }
  }
}
```

- `extensions` maps extension IDs (the plugin ID pattern) to `{format, data}`: `format` is a
  positive integer naming the data's format, and `data` is anything the extension reads.
  randl checks this envelope only, never `data`; each extension receives only its own.
- The data does not pin an extension version. An extension lists the formats it reads, so
  updating its code never breaks logged data, and data in a format it does not read shows a
  notice instead.
- At most 16 MiB. A larger file is announced with `error: "large"` and neither read nor served
  for display.
- A newer envelope `version` is announced with `error: "version"`, and one that does not follow
  the envelope with `error: "invalid"`. The media still displays.

`POST /api/media` announces each media file's companion in its entry's `companions`, by media
path, so a panel lays items out and loads extensions without reading the data:

```json
"companions": {
  "media/videos/clip_30_ab12.mp4": {
    "path": "media/videos/clip_30_ab12.randl.json",
    "bytes": 412,
    "digest": "bg-mx8k2p1",
    "extensions": { "frame-marks": 1 }
  }
}
```

`digest` changes with the file's size or time, and the response's revision changes when a
companion arrives or changes. The server reads each file's envelope once per digest. The
dashboard loads the data from `/api/run-file-preview?run=<run id>&path=<companion path>&digest=<digest>`,
which serves it as JSON, or `413` with `COMPANION_TOO_LARGE` over 16 MiB, only when an extension
that reads it is on.

The companion file is an ordinary run file: it is listed in the run's Files, counted in the
run's storage, and the [media limit](../contributing/storage.md#media-limit) counts it with its
media file and removes the two together. A media file without a companion displays as before.
Logging one with the W&B SDK is described in
[W&B compatibility](wandb-compatibility.md#companion-data).
