import type { EntryOrder } from './entry-order.mjs';
import type { TimelineEntry, MediaItemRef } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';

export interface CombinedSettings {
  order: EntryOrder;
  arc: string;
  hideOptional: boolean;
}
export interface TimelineSource {
  timeline: Timeline;
  entries: TimelineEntry[];
}
export interface CombinedOccurrence {
  source: Timeline;
  entry: TimelineEntry;
  media: MediaItemRef | null;
  arc: string;
  optional: boolean;
}
export function combinedSettings(params: URLSearchParams): CombinedSettings;
export function combinedSource(primaryName: string, params: URLSearchParams): string;
export function combinedLink(firstTimelineUrl: string, secondName: string, options?: Partial<CombinedSettings>): string;
export function combineTimelines(sources: TimelineSource[], options?: Partial<CombinedSettings>): {
  items: CombinedOccurrence[];
  arcs: string[];
  total: number;
};
