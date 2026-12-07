// The order of the Studies and Knowledge lists: the page's own order, or by when each item was
// last modified or created, newest or oldest first. It is kept in the URL as `?sort=`.
export type SortField = 'default' | 'updated' | 'created';
export type SortOrder = 'desc' | 'asc';
export type ListSort = { field: SortField; order: SortOrder };

export const defaultSort: ListSort = { field: 'default', order: 'desc' };

/** `updated`, `created:asc` and the like; anything else is the page's own order. */
export function readSort(value: string | null): ListSort {
  const [field, order = 'desc'] = (value ?? '').split(':');
  return (field === 'updated' || field === 'created') && (order === 'desc' || order === 'asc')
    ? { field, order }
    : defaultSort;
}

/** The `?sort=` value, empty for the page's own order. */
export function writeSort(sort: ListSort) {
  return sort.field === 'default' ? '' : sort.order === 'asc' ? sort.field + ':asc' : sort.field;
}

/** Keeps `?sort=` in the URL in step with the list's order. */
export function syncSortParam(sort: ListSort) {
  const url = new URL(location.href),
    value = writeSort(sort);
  if ((url.searchParams.get('sort') || '') === value) return;
  if (value) url.searchParams.set('sort', value);
  else url.searchParams.delete('sort');
  history.replaceState(history.state, '', url);
}

/** Compares two items by the chosen time, ties by id; null keeps the page's own order. */
export function timeComparator(sort: ListSort) {
  if (sort.field === 'default') return null;
  const field = sort.field,
    sign = sort.order === 'asc' ? 1 : -1;
  return (a: { id: string; created: number; updated: number }, b: typeof a) =>
    sign * (a[field] - b[field]) || a.id.localeCompare(b.id);
}
