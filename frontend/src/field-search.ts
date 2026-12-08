export type FieldRow = { id: string; name: string; value: unknown };

/** Unwraps W&B's `{value, desc}` wrapper around a top-level config value. */
function unwrap(value: unknown) {
  return value &&
    typeof value === 'object' &&
    Object.hasOwn(value, 'value') &&
    Object.keys(value).every((key) => key === 'value' || key === 'desc')
    ? (value as { value: unknown }).value
    : value;
}

/**
 * The rows of a run's config or summary. Without a query these are its top-level fields.
 * With one, each row is the shallowest field whose dotted path contains the query, ignoring
 * case, so a nested key such as `rl.algorithm.learning_rate` is found by any part of its path
 * and a matching branch is shown whole. Arrays and media values are not searched inside.
 * `wrapped` unwraps W&B's config layout; `system` keeps the `_`-prefixed top-level fields.
 */
export function fieldRows(
  fields: Record<string, unknown>,
  query: string,
  {
    system = false,
    wrapped = false,
    locale,
  }: { system?: boolean; wrapped?: boolean; locale?: string } = {},
): FieldRow[] {
  const needle = query.trim().toLocaleLowerCase(locale);
  const rows: FieldRow[] = [],
    seen = new Set<string>();
  const visit = (path: string, value: unknown) => {
    if (path.toLocaleLowerCase(locale).includes(needle)) {
      // A top-level key with a dot can spell a nested path too; the first one found is listed.
      if (!seen.has(path)) rows.push({ id: path, name: path, value });
      seen.add(path);
      return;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && !('_type' in value))
      for (const [key, child] of Object.entries(value)) visit(path + '.' + key, child);
  };
  for (const [name, value] of Object.entries(fields))
    if (system || !name.startsWith('_')) visit(name, wrapped ? unwrap(value) : value);
  return rows;
}

/**
 * The value at a dotted path, or `found: false` when the fields do not hold it. A key may
 * itself contain dots: at each level the path is matched against the object's own keys.
 */
export function fieldAt(
  fields: Record<string, unknown>,
  path: string,
  { wrapped = false }: { wrapped?: boolean } = {},
): { found: boolean; value?: unknown } {
  const walk = (
    value: unknown,
    rest: string,
    top: boolean,
  ): { found: boolean; value?: unknown } => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { found: false };
    for (const [key, raw] of Object.entries(value)) {
      const child = top && wrapped ? unwrap(raw) : raw;
      if (rest === key) return { found: true, value: child };
      if (rest.startsWith(key + '.')) {
        const found = walk(child, rest.slice(key.length + 1), false);
        if (found.found) return found;
      }
    }
    return { found: false };
  };
  return walk(fields, path, true);
}

export type PinnedRow = FieldRow & { pinned: boolean; missing: boolean };

/**
 * The config rows with the workspace's pinned paths first, in pin order, then the other rows.
 * A query narrows both. A pinned path this run did not log stays, marked `missing`, so every
 * run shows the same pinned keys.
 */
export function pinnedFieldRows(
  fields: Record<string, unknown>,
  query: string,
  pins: string[],
  options: { system?: boolean; wrapped?: boolean; locale?: string } = {},
): PinnedRow[] {
  const needle = query.trim().toLocaleLowerCase(options.locale);
  const pinned = pins
    .filter(
      (path) =>
        (options.system || !path.startsWith('_')) &&
        path.toLocaleLowerCase(options.locale).includes(needle),
    )
    .map((path) => {
      const { found, value } = fieldAt(fields, path, options);
      return {
        id: path,
        name: path,
        value: found ? value : undefined,
        pinned: true,
        missing: !found,
      };
    });
  const shown = new Set(pins);
  return [
    ...pinned,
    ...fieldRows(fields, query, options)
      .filter((row) => !shown.has(row.name))
      .map((row) => ({ ...row, pinned: false, missing: false })),
  ];
}

/** What a pin button needs: the pinned paths, how to toggle one, and the most allowed. */
export type FieldPins = { pins: string[]; toggle: (path: string) => void; limit: number };
