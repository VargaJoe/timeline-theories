import { safeName } from './content.mjs';
import { orderEntries } from './entry-order.mjs';

const arcName = value => typeof value === 'string' ? value.trim().normalize('NFC') : '';
const orderName = value => value === 'release' || value === 'manual' ? value : 'story';

export function combinedSettings(params) {
  return {
    order: orderName(params.get('order')),
    arc: arcName(params.get('arc')),
    hideOptional: params.get('optional') === 'hide',
  };
}

export function combinedSource(primaryName, params) {
  const names = params.getAll('with');
  if (names.length !== 1 || names[0].includes('#') || primaryName.includes('#') ||
      names[0].toLowerCase() === primaryName.toLowerCase()) {
    throw new Error('Choose a different timeline.');
  }
  return safeName(names[0]);
}

export function combinedLink(firstTimelineUrl, secondName, options = {}) {
  const url = new URL(firstTimelineUrl);
  const match = /^\/timelines\/([^/]+)\/?$/.exec(url.pathname);
  if (!match || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Expected a timeline link.');
  }
  const name = safeName(decodeURIComponent(match[1]));
  url.search = '';
  url.hash = '';
  url.searchParams.set('with', safeName(secondName));
  combinedSource(name, url.searchParams);
  url.searchParams.set('order', orderName(options.order));
  const arc = arcName(options.arc);
  if (arc) url.searchParams.set('arc', arc);
  if (options.hideOptional) url.searchParams.set('optional', 'hide');
  return url.href;
}

// The display client embeds readable references. The assistant passes the API
// snapshots and an ID map populated only with media it was allowed to read.
function occurrence({ timeline: source, mediaById }, entry) {
  const media = 'mediaItem' in entry ? entry.mediaItem : mediaById?.get(entry.MediaItem) ?? null;
  return {
    id: entry.id ?? entry.Id,
    position: entry.position ?? entry.Position,
    chronologicalDate: entry.chronologicalDate ?? entry.ChronologicalDate,
    releaseOrderPosition: entry.releaseOrderPosition ?? entry.ReleaseOrderPosition,
    mediaItem: media,
    item: {
      source, entry, media,
      arc: arcName(entry.arcGroup ?? entry.ArcGroup),
      optional: (entry.isOptional ?? entry.IsOptional) === true,
    },
  };
}

export function combineTimelines(sources, { order = 'story', arc, hideOptional = false } = {}) {
  if (sources.length !== 2 || new Set(sources.map(({ timeline }) => String(timeline.id ?? timeline.Id))).size !== 2) {
    throw new Error('Choose two different timelines.');
  }
  const groups = sources.map(source => source.entries.map(entry => occurrence(source, entry)));
  // Filter after ranking so toggling an arc can never change the relative
  // order of surviving entries by making release positions appear unique.
  const rows = order === 'manual'
    ? groups.flatMap(group => orderEntries(group, 'manual'))
    : orderEntries(groups.flat(), orderName(order));
  const all = rows.map(row => row.item);
  const arcs = [...new Set(all.map(item => item.arc).filter(Boolean))].sort();
  const target = arcName(arc);
  const items = all.filter(item => (!target || target === item.arc) && !(hideOptional && item.optional));
  return { items, arcs, total: all.length };
}
