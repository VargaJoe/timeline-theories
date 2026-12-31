function manualOrder(a, b) {
  return a.position - b.position || Number(a.id) - Number(b.id);
}

// ISO strings sort in UTC. An incomplete year follows all known dates in that
// year, and the final sentinel follows every valid year. The repository uses
// the first instant of year 1 for an empty DateTime.
const emptyDate = Date.parse('0001-01-01T00:00:00Z');
function dateKey(raw, fallbackYear) {
  const value = typeof raw === 'string' ? raw : '';
  if (/^\d{4}-\d\d-\d\d(?:T|$)/.test(value)) {
    const calendar = value.slice(0, 10);
    const day = new Date(calendar);
    const timestamp = new Date(value.includes('T') && !/(Z|[+-]\d\d:\d\d)$/.test(value) ? value + 'Z' : value);
    if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(calendar) &&
        timestamp.getTime() > emptyDate && timestamp.getUTCFullYear() <= 9999) {
      return timestamp.toISOString();
    }
  }
  const year = /^\d{4}$/.test(value) ? Number(value) : Number(fallbackYear);
  return Number.isInteger(year) && year > 0 && year <= 9999 ? String(year).padStart(4, '0') + '~' : '~';
}

export function hasReleasePositions(entries) {
  const used = new Set();
  return entries.every(({ releaseOrderPosition: position }) => {
    if (!Number.isSafeInteger(position) || position < 0 || used.has(position)) return false;
    used.add(position);
    return true;
  });
}

/** Sort complete occurrence sets. Never mutate the source or group by media ID. */
export function orderEntries(entries, order) {
  if (order === 'manual') return [...entries].sort(manualOrder);
  if (order === 'release' && hasReleasePositions(entries)) {
    return [...entries].sort((a, b) => a.releaseOrderPosition - b.releaseOrderPosition);
  }
  return entries.map(entry => ({
    entry,
    key: order === 'story' ? dateKey(entry.chronologicalDate) :
      dateKey(entry.mediaItem?.ReleaseDate, entry.mediaItem?.PublicationYear || entry.mediaItem?.Year),
  })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : manualOrder(a.entry, b.entry))
    .map(row => row.entry);
}
