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
  const rows: FieldRow[] = [];
  const visit = (path: string, value: unknown) => {
    if (path.toLocaleLowerCase(locale).includes(needle)) {
      rows.push({ id: path, name: path, value });
      return;
    }
    if (value && typeof value === 'object' && !Array.isArray(value) && !('_type' in value))
      for (const [key, child] of Object.entries(value)) visit(path + '.' + key, child);
  };
  for (const [name, value] of Object.entries(fields))
    if (system || !name.startsWith('_')) visit(name, wrapped ? unwrap(value) : value);
  return rows;
}
