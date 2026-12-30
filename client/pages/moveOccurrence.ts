import type { TimelineEntry } from '../services/timelineEntryService';

export function moveOccurrence(rows: TimelineEntry[], from: number, to: number) {
  if (from === to || !rows[from] || !rows[to]) return rows;
  const next = rows.slice();
  const [entry] = next.splice(from, 1);
  next.splice(to, 0, entry);
  return next;
}
