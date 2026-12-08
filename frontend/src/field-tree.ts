/** A field of a run's config or summary, shown as one row of the field tree. */
export type FieldNode = {
  /** The dotted path, with array elements as their index: `curriculum.stages.2.gate`. */
  path: string;
  /** The key within its parent: an object key, or an array element's index. */
  name: string;
  /** The key as shown: the name, or `[2]` for an array element. */
  key: string;
  value: unknown;
  /**
   * `section` holds other fields (an object, or an array holding objects or arrays); a `leaf`
   * is a scalar, an empty object or an array of scalars.
   */
  kind: 'section' | 'leaf';
};

/** One visible row: a field at a depth, or a pinned path this run did not log. */
export type FieldRow = {
  /** Unique among the rows: the group, the top-level row's label and the keys below it. */
  id: string;
  node: FieldNode;
  depth: number;
  /** The key to show, which is the whole path for a pinned field or a search result. */
  label: string;
  /** Where the query matches in `label`, as `[start, end]`. */
  match: [number, number] | null;
  open: boolean;
  missing: boolean;
  /**
   * The longest label among the row and its sibling fields that have a value (sections show a
   * count after their name instead), in characters. Their values align after it, so opening a
   * section lays out only its own fields and moves nothing else.
   */
  width: number;
};

/** What a pin button needs: the pinned paths, how to toggle one, and the most allowed. */
export type FieldPins = { pins: string[]; toggle: (path: string) => void; limit: number };

/** Unwraps W&B's `{value, desc}` wrapper around a top-level config value. */
function unwrap(value: unknown) {
  return value &&
    typeof value === 'object' &&
    Object.hasOwn(value, 'value') &&
    Object.keys(value).every((key) => key === 'value' || key === 'desc')
    ? (value as { value: unknown }).value
    : value;
}

export function kindOf(value: unknown): FieldNode['kind'] {
  if (!value || typeof value !== 'object') return 'leaf';
  if (Array.isArray(value))
    return value.some((item) => item && typeof item === 'object') ? 'section' : 'leaf';
  return Object.keys(value).length ? 'section' : 'leaf';
}

const node = (path: string, name: string, value: unknown, index = false): FieldNode => ({
  path,
  name,
  key: index ? `[${name}]` : name,
  value,
  kind: kindOf(value),
});

/** A section's fields, in logged order. */
export function childrenOf(parent: FieldNode): FieldNode[] {
  if (parent.kind !== 'section') return [];
  const value = parent.value as Record<string, unknown> | unknown[];
  return Array.isArray(value)
    ? value.map((item, index) => node(parent.path + '.' + index, String(index), item, true))
    : Object.entries(value).map(([key, item]) => node(parent.path + '.' + key, key, item));
}

/**
 * The top-level fields, in logged order. `wrapped` unwraps W&B's config layout; `system` keeps
 * the `_`-prefixed fields.
 */
export function fieldTree(
  fields: Record<string, unknown>,
  { system = false, wrapped = false }: { system?: boolean; wrapped?: boolean } = {},
): FieldNode[] {
  return Object.entries(fields)
    .filter(([key]) => system || !key.startsWith('_'))
    .map(([key, value]) => node(key, key, wrapped ? unwrap(value) : value));
}

/**
 * The field at a dotted path, or null when the fields do not hold it. A key may itself contain
 * dots: at each level the path is matched against the level's own keys, and an array's keys are
 * its indexes.
 */
export function fieldAt(roots: FieldNode[], path: string): FieldNode | null {
  const walk = (nodes: FieldNode[], rest: string): FieldNode | null => {
    for (const item of nodes) {
      if (rest === item.name) return item;
      if (rest.startsWith(item.name + '.')) {
        const found = walk(childrenOf(item), rest.slice(item.name.length + 1));
        if (found) return found;
      }
    }
    return null;
  };
  return walk(roots, path);
}

/** Every section's path, for expanding the whole tree. */
export function sectionPaths(roots: FieldNode[]): string[] {
  const paths: string[] = [];
  const visit = (item: FieldNode) => {
    if (item.kind !== 'section') return;
    paths.push(item.path);
    childrenOf(item).forEach(visit);
  };
  roots.forEach(visit);
  return paths;
}

/**
 * The rows to show. Without a query: the pinned paths first, then the tree, each section's
 * fields under it while it is open. With a query: each shallowest field whose dotted path holds
 * the query, ignoring case, named by its whole path, so a nested key is found by any part of its
 * path and a matching section can still be opened. Pinned paths stay first either way; one this
 * run did not log is `missing`. `open` takes a row's group and path.
 */
export function fieldRows(
  roots: FieldNode[],
  {
    query = '',
    pins = [],
    system = false,
    locale,
    open,
  }: {
    query?: string;
    pins?: string[];
    system?: boolean;
    locale?: string;
    open: (group: 'pinned' | 'fields', path: string) => boolean;
  },
): { pinned: FieldRow[]; fields: FieldRow[] } {
  const needle = query.trim().toLocaleLowerCase(locale);
  const lower = (text: string) => text.toLocaleLowerCase(locale);
  const matchIn = (label: string): [number, number] | null => {
    if (!needle) return null;
    const start = lower(label).indexOf(needle);
    return start < 0 ? null : [start, start + needle.length];
  };
  const emit = (
    rows: FieldRow[],
    group: 'pinned' | 'fields',
    item: FieldNode,
    depth: number,
    label: string,
    width = 0,
    // A row's id follows the keys from its top-level row, since paths can repeat: a pin inside
    // another open pin, or a top-level key with a dot that spells a nested path.
    id = group + ':' + label,
  ) => {
    const isOpen = item.kind === 'section' && open(group, item.path);
    rows.push({
      id,
      node: item,
      depth,
      label,
      match: depth === 0 ? matchIn(label) : null,
      open: isOpen,
      missing: false,
      width,
    });
    if (isOpen) {
      const children = childrenOf(item),
        widest = Math.max(
          0,
          ...children.filter((child) => child.kind !== 'section').map((child) => child.key.length),
        );
      for (const child of children)
        emit(rows, group, child, depth + 1, child.key, widest, id + '\u0000' + child.name);
    }
  };
  // Top-level values align after the longest top-level label of their group that has one.
  const alignTop = (rows: FieldRow[]) => {
    const widest = Math.max(
      0,
      ...rows
        .filter((row) => !row.depth && row.node.kind !== 'section')
        .map((row) => row.label.length),
    );
    for (const row of rows) if (!row.depth) row.width = widest;
    return rows;
  };

  const pinned: FieldRow[] = [];
  for (const path of pins) {
    if (!system && path.startsWith('_')) continue;
    if (needle && !lower(path).includes(needle)) continue;
    const found = fieldAt(roots, path);
    if (found) emit(pinned, 'pinned', found, 0, path);
    else
      pinned.push({
        id: 'pinned:' + path,
        node: { path, name: path, key: path, value: undefined, kind: 'leaf' },
        depth: 0,
        label: path,
        match: matchIn(path),
        open: false,
        missing: true,
        width: 0,
      });
  }

  const fields: FieldRow[] = [],
    seen = new Set<string>();
  const search = (item: FieldNode) => {
    if (lower(item.path).includes(needle)) {
      // A top-level key with a dot can spell a nested path too; the first one found is listed.
      if (!seen.has(item.path)) emit(fields, 'fields', item, 0, item.path);
      seen.add(item.path);
    } else childrenOf(item).forEach(search);
  };
  if (needle) roots.forEach(search);
  else for (const item of roots) emit(fields, 'fields', item, 0, item.key);
  return { pinned: alignTop(pinned), fields: alignTop(fields) };
}

/** A leaf's text: numbers as logged (`3e-7`), strings bare, arrays of scalars inline. */
export function leafText(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map((item) => JSON.stringify(item)).join(', ') + ']';
  if (value && typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** The clipboard text of a field: a scalar as shown, anything else as indented JSON. */
export function copyText(value: unknown): string {
  return value && typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
}
