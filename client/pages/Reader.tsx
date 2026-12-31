import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LazyImage } from '../components/LazyImage';
import { MediaCoverMontage } from '../components/MediaCoverMontage';
import { TimelineCover } from '../components/TimelineCover';
import { routeSegment } from '../routeSegment.mjs';
import type { TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { selectImageUrl } from '../utils/imageVariants';
import { occurrenceId } from './timelineOrder';
import { getCoverImageUrl } from './timelineDetailDisplay';

export function ReaderCover({ timeline, entries }: { timeline: Timeline; entries: TimelineEntry[] }) {
  const covers = entries.slice(0, 50).map(({ mediaItem }) => mediaItem &&
    selectImageUrl(mediaItem.image, getCoverImageUrl(mediaItem) || '', 160)).filter((url): url is string => !!url);
  return <div className="tt-art">
    {timeline.image && timeline.image.state !== 'legacy'
      ? <TimelineCover image={timeline.image} label={timeline.displayName + ' cover'} />
      : timeline.coverImageUrl ? <img src={timeline.coverImageUrl} alt="" />
      : <MediaCoverMontage coverUrls={[...new Set(covers)]} timelineName={timeline.displayName} />}
  </div>;
}

// History stores only the occurrence and its viewport offset. The same work
// can appear twice, even within a single source.
function remember(event: MouseEvent<HTMLAnchorElement>) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return;
  const link = event.currentTarget;
  const readerReturn = { url: location.href, id: link.id, offset: link.getBoundingClientRect().top };
  history.replaceState({ ...history.state, readerReturn }, '');
}

export function OccurrenceList({ entries, source, progress, actions }: {
  entries: TimelineEntry[];
  source?: (index: number) => ReactNode;
  actions?: (entry: TimelineEntry, index: number) => ReactNode;
  progress?: (entry: TimelineEntry, index: number) => ReactNode;
}) {
  const restored = useRef(false);
  useLayoutEffect(() => {
    const saved = window.history.state?.readerReturn;
    if (restored.current || saved?.url !== location.href || !Number.isFinite(saved.offset)) return;
    const link = document.getElementById(saved.id);
    if (!link) return;
    restored.current = true;
    history.replaceState({ ...history.state, readerReturn: undefined }, '');
    link.focus({ preventScroll: true });
    window.scrollBy(0, link.getBoundingClientRect().top - saved.offset);
  }, [entries]);

  return <ol className="tt-track">
    {entries.map((entry, index) => {
      const media = entry.mediaItem;
      const name = media?.DisplayName || entry.displayName || 'Untitled';
      const release = media?.ReleaseDate;
      const year = media?.PublicationYear || (release?.startsWith('0001-01-01') ? undefined : release?.match(/^\d{4}/)?.[0]);
      const suffix = ' (' + year + ')';
      const title = year && name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
      const cover = media && getCoverImageUrl(media);
      const initial = Array.from(title.trim())[0];
      const id = occurrenceId(entry);
      return <li key={id} id={id} tabIndex={-1} className="tt-stop">
        <span className="tt-rank" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
        <div className="tt-art">
          {media && (cover || media.image && media.image.state !== 'legacy')
            ? <LazyImage image={media.image} src={cover || ''} alt="" placeholder={initial} />
            : <span aria-hidden="true" className="tt-monogram">{initial}</span>}
        </div>
        <div className="tt-event">
          <div className="tt-meta">
            {source?.(index)}
            {media?.MediaType && <span>{media.MediaType}</span>}
            {year && <span>{year}</span>}
            {entry.isOptional && <span className="tt-label">Optional</span>}
          </div>
          <h2>{entry.mediaItem
            ? <Link id={id + '-link'} state={{ readerOrigin: source ? 'combined' : 'timeline' }}
                onClick={remember} to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}>{title}</Link>
            : title}</h2>
          {entry.arcGroup && <div className="tt-arc">{entry.arcGroup}</div>}
          {entry.notes && <p>{entry.notes}</p>}
          {progress?.(entry, index)}
          {actions?.(entry, index)}
        </div>
      </li>;
    })}
  </ol>;
}
