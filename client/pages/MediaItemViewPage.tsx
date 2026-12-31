import { lazy, Suspense, useState, useEffect } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { captureOperationContext, subscribePermissions } from '../services/displayRepository';
import { routeSegment } from '../routeSegment.mjs';
import { readRelatedTimelines, getMediaCoverUrl, readMediaItemByName, type MediaDetail } from '../services/mediaReader';
import { useEditorMode } from '../context/EditorMode';
import { LazyImage } from '../components/LazyImage';

const MediaImageTools = lazy(() => import('../components/MediaEditorActions').then(module => ({ default: module.MediaImageTools })));

function formatDate(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
}

function externalLinks(item: MediaDetail) {
  const links = new Map<string, string>();
  if (!item.ExternalLinks) return links;

  // Older records contain a single URL. Imports can supply a mix of URLs and provider IDs.
  let data: unknown;
  try { data = JSON.parse(item.ExternalLinks); } catch { data = item.ExternalLinks; }
  if (typeof data === 'string') data = { url: data };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return links;

  const series = item.MediaType.toLowerCase().startsWith('tv');
  for (const [key, value] of Object.entries(data)) {
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const target = String(value).trim();
    const provider = key.toLowerCase();
    if (/^https?:\/\//i.test(target)) {
      try {
        const url = new URL(target);
        if (!url.username && !url.password) {
          const label = provider === 'url' || !key.trim() ? 'External Link' : key[0].toUpperCase() + key.slice(1);
          links.set(label, url.href);
        }
      } catch { /* Skip malformed links without hiding the other sources. */ }
    } else if (provider === 'imdb' && /^tt\d+$/.test(target)) {
      links.set('IMDb', `https://www.imdb.com/title/${target}/`);
    } else if (provider === 'tmdb' && /^\d+$/.test(target)) {
      links.set('TMDb', `https://www.themoviedb.org/${series ? 'tv' : 'movie'}/${target}`);
    } else if (provider === 'trakt' && /^[a-z0-9_-]+$/i.test(target)) {
      links.set('Trakt', `https://trakt.tv/${series ? 'shows' : 'movies'}/${target}`);
    } else if (provider === 'tvdb' && /^\d+$/.test(target)) {
      links.set('TVDB', `https://www.thetvdb.com/?tab=series&id=${target}`);
    }
  }
  return links;
}

function MediaBack() {
  const navigate = useNavigate();
  const origin = useLocation().state?.readerOrigin;
  const source = origin === 'timeline' ? 'Timeline' : origin === 'combined' ? 'Combined Timelines'
    : origin === 'library' ? 'Media Library' : null;
  const arrow = <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
    <path d="M20 12H4m7-7-7 7 7 7" />
  </svg>;
  return source && window.history?.state?.idx > 0
    ? <button className="tt-detail-back" type="button" onClick={() => navigate(-1)}>{arrow}Back to {source}</button>
    : <Link className="tt-detail-back" to="/media-library">{arrow}Back to Media Library</Link>;
}

function RelatedTimelines({ mediaId }: { mediaId: number }) {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<Awaited<ReturnType<typeof readRelatedTimelines>> | null>();
  useEffect(() => {
    if (!open || rows !== undefined) return;
    const controller = new AbortController();
    void readRelatedTimelines(mediaId, controller.signal).then(result => {
      if (!controller.signal.aborted) setRows(result);
    }).catch(() => { if (!controller.signal.aborted) setRows(null); });
    return () => controller.abort();
  }, [open, rows, mediaId]);

  return <section>
    <button className="tt-button" type="button" aria-expanded={open} onClick={() => {
      if (rows === null) setRows(undefined);
      setOpen(!open);
    }}>{open ? 'Hide timelines' : 'Find timelines with this title'}</button>
    {open && (rows === undefined ? <p role="status">Finding timelines…</p>
      : rows === null ? <p role="alert">Could not load timelines. Close and reopen to try again.</p>
      : rows.length ? rows.map(timeline => <Link key={timeline.Id} className="tt-choice"
          to={`/timelines/${routeSegment(timeline.Name)}`}>{timeline.DisplayName || timeline.Name}</Link>)
      : <p role="status">No listed timelines found.</p>)}
  </section>;
}

function MediaArticle({ item }: { item: MediaDetail }) {
  const editor = useEditorMode();
  const cover = getMediaCoverUrl(item);
  const title = item.Title || item.DisplayName;
  const type = item.MediaType.replace(/^tv(?=episode|season|series)/i, 'TV ').replace(/^videogame$/i, 'Video Game');
  const tags = item.Tags?.split(',').map(tag => tag.trim()).filter(Boolean);
  const links = externalLinks(item);
  const initial = Array.from(title.trim())[0];

  return <article className="tt-detail-article">
    <div className="tt-art">
      {(item.image && item.image.state !== 'legacy') || cover
        ? <LazyImage src={cover} image={item.image} alt={title + ' cover'} placeholder={initial}
            style={{ position: 'absolute', objectFit: 'contain', background: 'transparent' }} />
        : <span className="tt-monogram" aria-hidden="true">{initial}</span>}
    </div>
    <header>
      <div className="tt-meta">
        {type}
        {!!item.Year && !title.includes(String(item.Year)) && <span className="tt-label">{item.Year}</span>}
        {item.Genre && <span className="tt-label">{item.Genre}</span>}
      </div>
      <h1>{title}</h1>
      {item.Subtitle && item.Subtitle !== title && <p className="tt-detail-subtitle">{item.Subtitle}</p>}
      {item.ReleaseDate && <p className="tt-detail-release">Released {formatDate(item.ReleaseDate)}</p>}
    </header>
    <div className="tt-detail-body">
      {item.Description && <p className="tt-detail-description">{item.Description}</p>}
      {!!tags?.length && <div className="tt-detail-tags">{tags.map((tag, index) => <span key={index}>#{tag}</span>)}</div>}
      {links.size > 0 && <section>
        <h2>External Links</h2>
        <div className="tt-detail-links">
          {Array.from(links, ([label, url]) => <a key={label} className="tt-button" href={url} target="_blank" rel="noopener noreferrer">
            {label}
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M6 18 18 6M6 6h12v12" />
            </svg>
          </a>)}
        </div>
      </section>}
      {editor && <Suspense fallback={<p role="status">Loading image tools…</p>}>
        <MediaImageTools item={item} />
      </Suspense>}
      <RelatedTimelines key={item.Id} mediaId={item.Id} />
      <footer>
        {item.CreationDate && <span>Created {formatDate(item.CreationDate)}</span>}
        {['tvseries', 'show', 'tvseason', 'season', 'tvepisode', 'episode'].includes(item.MediaType.toLowerCase()) && <span>
          Series data may include <a href="https://www.tvmaze.com/">TVmaze</a> (<a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA</a>)
        </span>}
        <span>ID {item.Id}</span>
      </footer>
    </div>
  </article>;
}

export function MediaItemViewPage() {
  const { id: mediaName } = useParams();
  const [mediaItem, setMediaItem] = useState<MediaDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [permissionRevision, setPermissionRevision] = useState(0);

  useEffect(() => subscribePermissions(() => {
    setMediaItem(null);
    setLoading(true);
    setPermissionRevision(value => value + 1);
  }), []);

  useEffect(() => {
    if (!mediaName) { setLoading(false); return; }
    const controller = new AbortController();
    const checkContext = captureOperationContext();
    const active = () => {
      if (controller.signal.aborted) return false;
      try { checkContext(); return true; } catch { return false; }
    };
    void readMediaItemByName(mediaName, controller.signal).then(item => {
      if (active()) setMediaItem(item);
    }).catch(() => {
      if (active()) setMediaItem(null);
    }).finally(() => {
      if (active()) setLoading(false);
    });
    return () => controller.abort();
  }, [mediaName, permissionRevision]);

  return <div className="tt-catalog tt-reader tt-media-detail">
    <div className="tt-detail-inner">
      <MediaBack />
      {loading ? <p role="status" className="tt-status">Loading media item…</p>
        : mediaItem ? <MediaArticle item={mediaItem} />
        : <div className="tt-empty">
          <h1>Media Item Unavailable</h1>
          <p role="status">This media item is unavailable.</p>
        </div>}
    </div>
  </div>;
}
