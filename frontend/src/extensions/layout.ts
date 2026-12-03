// Panel extensions (docs/reference/panel-extensions.md): which extensions show at an item and
// where their slots go. Pure, with no imports, so unit tests load it directly.

export type Edge = 'top' | 'bottom' | 'left' | 'right';
export type Rect = { left: number; top: number; width: number; height: number };
/** An extension as the host sees it: its manifest fields that decide where and when it shows. */
export type ExtensionInfo = {
  id: string;
  enabled: boolean;
  formats?: number[];
  slots?: { name: string; edge: Edge; size: number }[];
};
/**
 * A slot an extension takes beside the content, keyed `<extension id>/<slot name>`: its edge,
 * and its size as a share of the content's width (left, right) or height (top, bottom).
 */
export type Slot = { id: string; edge: Edge; size: number };
export const slotKey = (extension: string, slot: string) => extension + '/' + slot;
/**
 * What happens to each extension at an item:
 * - `on`: it mounts;
 * - `off`: the viewer turned it off;
 * - `idle`: nothing asks for it (no data declares it and the viewer did not turn it on);
 * - `missing`, `disabled`, `format`: the item's data declares it, but it is not installed, is
 *   disabled, or does not read the declared format.
 * `choices` is the panel's `extensions` setting, where null follows the data as an absent key
 * does; `declared` the item's extensions by format.
 */
export type ExtensionState = {
  id: string;
  state: 'on' | 'off' | 'idle' | 'missing' | 'disabled' | 'format';
  /** The format the item's data declares, if it declares this extension. */
  format?: number;
  extension?: ExtensionInfo;
};
export function extensionStates(
  applicable: readonly ExtensionInfo[],
  declared: Record<string, number> = {},
  choices: Record<string, boolean | null> = {},
): ExtensionState[] {
  const states: ExtensionState[] = [];
  for (const extension of applicable) {
    const format = declared[extension.id],
      asked = format !== undefined,
      choice = choices[extension.id];
    let state: ExtensionState['state'];
    if (choice === false) state = 'off';
    else if (!asked) state = choice === true && extension.enabled ? 'on' : 'idle';
    else if (!extension.enabled) state = 'disabled';
    else if (!(extension.formats || []).includes(format)) state = 'format';
    else state = 'on';
    states.push({ id: extension.id, state, extension, ...(asked ? { format } : {}) });
  }
  // Declared extensions this panel cannot show at all: not installed, or not for this panel.
  for (const [id, format] of Object.entries(declared))
    if (!applicable.some((extension) => extension.id === id))
      states.push({ id, state: choices[id] === false ? 'off' : 'missing', format });
  return states;
}
/** The slots of the extensions that are on, at the edge the viewer chose or the manifest's. */
export function activeSlots(
  states: readonly ExtensionState[],
  placement: Record<string, Edge> = {},
): Slot[] {
  return states.flatMap(({ id, state, extension }) =>
    state === 'on'
      ? (extension?.slots || []).map((slot) => {
          const key = slotKey(id, slot.name);
          return { id: key, edge: placement[key] || slot.edge, size: slot.size };
        })
      : [],
  );
}
function shares(slots: readonly Slot[]) {
  const sum = (edge: Edge) =>
    slots.reduce((total, slot) => total + (slot.edge === edge ? slot.size : 0), 0);
  return { top: sum('top'), bottom: sum('bottom'), left: sum('left'), right: sum('right') };
}
/** Width over height of the content and its slots together. */
export function compositeAspect(aspect: number, slots: readonly Slot[]) {
  const share = shares(slots);
  return (aspect * (1 + share.left + share.right)) / (1 + share.top + share.bottom);
}
/**
 * Places the content and its slots inside a box. With a content aspect, the content keeps it
 * and the whole is as large as fits, centred; without one (a chart that fills its area), the
 * content takes what the slots leave. Slots on one edge stack outwards in order.
 */
export function placeSlots(
  box: { width: number; height: number },
  slots: readonly Slot[],
  aspect?: number,
) {
  const share = shares(slots);
  let width: number, height: number;
  if (aspect && aspect > 0) {
    height = Math.min(
      box.width / (aspect * (1 + share.left + share.right)),
      box.height / (1 + share.top + share.bottom),
    );
    width = aspect * height;
  } else {
    width = box.width / (1 + share.left + share.right);
    height = box.height / (1 + share.top + share.bottom);
  }
  const totalWidth = width * (1 + share.left + share.right),
    totalHeight = height * (1 + share.top + share.bottom),
    left = (box.width - totalWidth) / 2 + width * share.left,
    top = (box.height - totalHeight) / 2 + height * share.top,
    content: Rect = { left, top, width, height },
    placed: Record<string, Rect> = {},
    reach = { top: top, bottom: top + height, left: left, right: left + width };
  for (const slot of slots) {
    const across = slot.edge === 'left' || slot.edge === 'right',
      size = across ? width * slot.size : height * slot.size;
    if (slot.edge === 'top') {
      reach.top -= size;
      placed[slot.id] = { left, top: reach.top, width, height: size };
    } else if (slot.edge === 'bottom') {
      placed[slot.id] = { left, top: reach.bottom, width, height: size };
      reach.bottom += size;
    } else if (slot.edge === 'left') {
      reach.left -= size;
      placed[slot.id] = { left: reach.left, top, width: size, height };
    } else {
      placed[slot.id] = { left: reach.right, top, width: size, height };
      reach.right += size;
    }
  }
  return { content, slots: placed };
}
/**
 * Where a picture shows inside its box with `object-fit: contain`, or with `cover`, where it
 * fills the box and its overflow is cropped.
 */
export function fitPicture(
  box: { width: number; height: number },
  picture: { width: number; height: number },
  fit: 'contain' | 'cover' = 'contain',
): Rect {
  if (!(picture.width > 0 && picture.height > 0)) return { left: 0, top: 0, ...box };
  const scale = (fit === 'cover' ? Math.max : Math.min)(
    box.width / picture.width,
    box.height / picture.height,
  );
  return {
    left: (box.width - picture.width * scale) / 2,
    top: (box.height - picture.height * scale) / 2,
    width: picture.width * scale,
    height: picture.height * scale,
  };
}
