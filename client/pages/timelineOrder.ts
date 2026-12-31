import { orderEntries } from '../domain/entry-order.mjs';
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

export function visibleEntries(entries: TimelineEntry[], order: TimelineOrder, publisherSeries: boolean, complete: boolean) {
  // The SDK already streams the default order. Other views need every page,
  // including the last one, before we can display a reliable first rank.
  if (order === 'publisher' || (order === 'manual' && !publisherSeries)) return entries;
  if (!complete) return [];
  return orderEntries(entries, order);
}

export function occurrenceId(entry: TimelineEntry) {
  return 'occurrence-' + entry.timelineId + '-' + entry.id;
}
