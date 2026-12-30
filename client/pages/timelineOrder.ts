import { readEntryDate } from '../services/contentValues';
import type { TimelineEntry } from '../services/timelineEntryService';

export const orderLabels = {
  manual: 'Curated order',
  story: 'Story order',
  release: 'Release order',
  publisher: 'Publisher series',
};
export type TimelineOrder = keyof typeof orderLabels;

export function resolveOrder(value: string | null, publisherSeries: boolean): TimelineOrder {
  if (value === 'manual' || value === 'story' || value === 'release') return value;
  return publisherSeries ? 'publisher' : 'manual';
}

export function orderParams(params: URLSearchParams, order: TimelineOrder) {
  const next = new URLSearchParams(params);
  next.set('order', order);
  return next;
}

// Keep personal searches and unrelated parameters out of the public URL.
export function readerLink(href: string, order: TimelineOrder) {
  const url = new URL(href);
  url.search = orderParams(new URLSearchParams(), order).toString();
  url.hash = '';
  return url.href;
}

export function timelineListSearch(state: { q?: unknown; filter?: unknown } | null) {
  const params = new URLSearchParams();
  if (typeof state?.q === 'string' && state.q) params.set('q', state.q);
  else if (typeof state?.filter === 'string' && state.filter) params.set('filter', state.filter);
  return params.toString();
}

function manualOrder(a: TimelineEntry, b: TimelineEntry) {
  return a.position - b.position || Number(a.id) - Number(b.id);
}

// ISO strings sort in UTC. An incomplete year follows all known dates in that
// year, and the final sentinel follows every valid year.
function dateKey(raw?: string, fallbackYear?: number): string {
  const value = readEntryDate(raw);
  if (value && /^\d{4}-\d\d-\d\d(?:T|$)/.test(value)) {
    const calendar = value.slice(0, 10);
    const day = new Date(calendar);
    const timestamp = new Date(value.includes('T') && !/(Z|[+-]\d\d:\d\d)$/.test(value) ? value + 'Z' : value);
    if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(calendar) &&
        Number.isFinite(timestamp.getTime()) && timestamp.getUTCFullYear() > 0 && timestamp.getUTCFullYear() <= 9999) {
      return timestamp.toISOString();
    }
  }
  const year = value && /^\d{4}$/.test(value) ? Number(value) : Number(fallbackYear);
  return Number.isInteger(year) && year > 0 && year <= 9999 ? String(year).padStart(4, '0') + '~' : '~';
}

function hasReleasePositions(entries: TimelineEntry[]) {
  const used = new Set<number>();
  return entries.every(({ releaseOrderPosition: position }) => {
    if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0 || used.has(position)) return false;
    used.add(position);
    return true;
  });
}

export function visibleEntries(entries: TimelineEntry[], order: TimelineOrder, publisherSeries: boolean, complete: boolean) {
  // The SDK already streams the default order. Other views need every page,
  // including the last one, before we can display a reliable first rank.
  if (order === 'publisher' || (order === 'manual' && !publisherSeries)) return entries;
  if (!complete) return [];
  if (order === 'manual') return [...entries].sort(manualOrder);
  if (order === 'release' && hasReleasePositions(entries)) {
    return [...entries].sort((a, b) => a.releaseOrderPosition! - b.releaseOrderPosition!);
  }
  return entries.map(entry => ({
    entry,
    key: order === 'story' ? dateKey(entry.chronologicalDate) :
      dateKey(entry.mediaItem?.ReleaseDate, entry.mediaItem?.PublicationYear),
  })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : manualOrder(a.entry, b.entry))
    .map(row => row.entry);
}
