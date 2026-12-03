// The files of a logged W&B media value (docs/reference/panel-api.md). A single file
// (`image-file`, `video-file`, `audio-file`, ...) is one item; a list logged under one key is
// a collection: `images/separated` lists `filenames`, `videos`, `audio` and `html` list file
// descriptors, and `object3D` lists `objects`. Collections may carry `captions` (or `false`)
// and other arrays parallel to the files. Shared by the backend and the browser bundle.

export type MediaItem = {
  path: string;
  caption?: string;
  sha256?: string;
  width?: number;
  height?: number;
};
type Value = Record<string, any>;
/** The field of each collection type that lists its files as descriptors. */
const descriptorLists: Record<string, string> = {
  videos: 'videos',
  audio: 'audio',
  html: 'html',
  object3D: 'objects',
};
function listKey(value: Value) {
  const key = descriptorLists[value._type];
  if (key && Array.isArray(value[key])) return key;
  return Array.isArray(value.filenames) ? 'filenames' : undefined;
}
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
const size = (value: unknown) => (typeof value === 'number' && value > 0 ? value : undefined);

/** The files of a logged value, in logged order; none for values without files. */
export function mediaItems(value: unknown): MediaItem[] {
  if (!value || typeof value !== 'object') return [];
  const v = value as Value,
    key = listKey(v);
  if (!key) return typeof v.path === 'string' ? [item(v, v.caption)] : [];
  const captions = Array.isArray(v.captions) ? v.captions : [];
  return (v[key] as unknown[]).flatMap((entry, index) => {
    if (key === 'filenames')
      return typeof entry === 'string'
        ? [{ ...item({ width: v.width, height: v.height }, captions[index]), path: entry }]
        : [];
    const file = entry as Value;
    return file && typeof file.path === 'string'
      ? [item(file, captions[index] ?? file.caption)]
      : [];
  });
}
function item(file: Value, caption: unknown): MediaItem {
  const result: MediaItem = { path: file.path };
  if (text(caption)) result.caption = caption as string;
  if (text(file.sha256)) result.sha256 = file.sha256;
  if (size(file.width) && size(file.height)) {
    result.width = file.width;
    result.height = file.height;
  }
  return result;
}
/** The number of files of a logged value; a value without files counts as one entry. */
export function mediaCount(value: unknown) {
  if (!value || typeof value !== 'object') return 0;
  const key = listKey(value as Value);
  return key ? (value as Value)[key].length : 1;
}
/**
 * The value with only its first `count` files: the file list and every array parallel to it
 * (captions, durations, sample rates, masks, boxes) are shortened together.
 */
export function limitMedia<T>(value: T, count: number): T {
  if (!value || typeof value !== 'object') return value;
  const v = value as Value,
    key = listKey(v);
  if (!key || v[key].length <= count) return value;
  const length = v[key].length;
  return Object.fromEntries(
    Object.entries(v).map(([name, field]) => [
      name,
      Array.isArray(field) && field.length === length ? field.slice(0, count) : field,
    ]),
  ) as T;
}
/**
 * Every run file a logged value names: its own files and the files of what is drawn on them
 * (masks, boxes), wherever the descriptor nests them.
 */
export function mediaPaths(value: unknown, found = new Set<string>(), depth = 0): Set<string> {
  if (!value || typeof value !== 'object' || depth > 8) return found;
  if (Array.isArray(value)) {
    for (const item of value) mediaPaths(item, found, depth + 1);
    return found;
  }
  for (const [name, field] of Object.entries(value as Value)) {
    if (name === 'path' && typeof field === 'string' && field) found.add(field);
    else if (name === 'filenames' && Array.isArray(field)) {
      for (const path of field) if (typeof path === 'string' && path) found.add(path);
    } else if (field && typeof field === 'object') mediaPaths(field, found, depth + 1);
  }
  return found;
}
/** The size limit of a companion data file; larger ones are not read or served. */
export const companionMaxBytes = 16 * 1024 * 1024;
/**
 * The run file that holds a media file's companion data (docs/reference/panel-extensions.md):
 * the media path with its extension replaced by `.randl.json`.
 */
export function companionPath(path: string) {
  const slash = path.lastIndexOf('/'),
    dot = path.lastIndexOf('.');
  return (dot > slash + 1 ? path.slice(0, dot) : path) + '.randl.json';
}
export const companionSchema = 'randl.companion';
export const companionVersion = 1;
/** An extension ID, as plugin IDs are. */
const extensionId = /^[a-z][a-z0-9-]{1,63}$/;
/**
 * A companion file's declarations: each extension ID with the data format it names, or why
 * the file is not read (a newer envelope version, or one that does not follow the envelope).
 * Only the envelope is checked; each extension's `data` belongs to the extension.
 */
export function companionDeclarations(
  value: unknown,
): { extensions: Record<string, number> } | { error: 'version' | 'invalid' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'invalid' };
  const v = value as Value;
  if (v.schema !== companionSchema || !Number.isInteger(v.version) || v.version < 1)
    return { error: 'invalid' };
  if (v.version > companionVersion) return { error: 'version' };
  const list = v.extensions;
  if (!list || typeof list !== 'object' || Array.isArray(list)) return { error: 'invalid' };
  const extensions: Record<string, number> = {};
  for (const [id, entry] of Object.entries(list as Value)) {
    if (
      !extensionId.test(id) ||
      !entry ||
      typeof entry !== 'object' ||
      !Number.isInteger(entry.format) ||
      entry.format < 1 ||
      !Object.hasOwn(entry, 'data')
    )
      return { error: 'invalid' };
    extensions[id] = entry.format;
  }
  return { extensions };
}
