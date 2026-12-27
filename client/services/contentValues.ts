/** SenseNet represents even single-value Choice fields as arrays. */
export function singleChoice(value: string | string[] | undefined): string | undefined {
  if (!Array.isArray(value)) return value;
  if (value.length > 1) throw new Error('Unexpected multiple values in a single Choice field');
  return value[0];
}

// SenseNet skips null DateTime PATCH values. Its DateTimeField imports empty
// values as StorageSchema.DateTimeMinValue. Reserve that instant for empty dates.
export const emptyEntryDate = '0001-01-01T00:00:00Z';
export function readEntryDate(value: unknown): string | undefined {
  // Unset fields can also arrive without a timezone. Avoid local timezone conversion.
  if (typeof value !== 'string' || !value || /^0001-01-01T00:00:00(?:\.0+)?$/.test(value)) return undefined;
  return Date.parse(value) === Date.parse(emptyEntryDate) ? undefined : value;
}

// The repository may return fewer rows than requested before the final page.
export function lastContentPage(page: { results: unknown[]; __count?: number | string }, received: number, requested: number) {
  if (page.__count == null) return page.results.length < requested;
  const total = Number(page.__count);
  if (!Number.isSafeInteger(total) || total < 0 || (!page.results.length && received < total)) {
    throw new Error('Incomplete timeline entries.');
  }
  return received >= total;
}
