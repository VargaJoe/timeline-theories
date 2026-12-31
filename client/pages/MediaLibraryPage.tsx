import { routeSegment } from '../routeSegment.mjs';
import { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { useListReturn } from '../hooks/useListReturn';
import { Link } from 'react-router-dom';
import { readMediaCards, getMediaCoverUrl, type MediaCard } from '../services/mediaReader';
import { useEditorMode } from '../context/EditorMode';
import { Catalog } from '../components/Catalog';
import { useCatalogFilter } from '../hooks/useCatalogFilter';
import { LazyImage } from '../components/LazyImage';
import { siteConfig } from '../configuration';
import { captureOperationContext, subscribePermissions } from '../services/displayRepository';

const MediaCreateAccess = lazy(() => import('../components/MediaEditorActions').then(module => ({ default: module.MediaCreateAccess })));
const MediaCardActions = lazy(() => import('../components/MediaEditorActions').then(module => ({ default: module.MediaCardActions })));
const BookImportDialog = lazy(() => import('../components/BookImportDialog').then(module => ({ default: module.BookImportDialog })));

// Media types from MediaItem content type definition (see deployment/contenttypes/MediaItem.xml)
const MEDIA_TYPES = [
  { value: 'movie', label: 'Movie' },
  { value: 'tvepisode', label: 'TV Episode' },
  { value: 'tvseason', label: 'TV Season' },
  { value: 'tvseries', label: 'TV Series' },
  { value: 'book', label: 'Book' },
  { value: 'comic', label: 'Comic' },
  { value: 'videogame', label: 'Video Game' },
  { value: 'podcast', label: 'Podcast' },
  { value: 'documentary', label: 'Documentary' },
  { value: 'other', label: 'Other' },
];

export default function MediaLibraryPage() {
  const editor = useEditorMode();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const filter = useCatalogFilter(true, true);
  const { query: appliedSearchQuery, letter: characterFilter } = filter;
  const [visibleMediaItems, setLoadedMediaItems] = useState<MediaCard[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [permissionRevision, setPermissionRevision] = useState(0);

  const listReturn = useListReturn(siteConfig.timelineList.allViewPageSize, visibleMediaItems.length, loading);

  const [showBookImportDialog, setShowBookImportDialog] = useState(false);
  useEffect(() => { if (!editor) setShowBookImportDialog(false); }, [editor]);
  useEffect(() => subscribePermissions(() => {
    request.current?.abort();
    setLoadedMediaItems([]);
    setShowBookImportDialog(false);
    setHasMore(false);
    setLoading(true);
    setPermissionRevision(value => value + 1);
  }), []);

  const loadMediaItems = useCallback(async (reset: boolean = false, customSkip?: number) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const checkContext = captureOperationContext();
    const active = () => {
      if (controller.signal.aborted) return false;
      try { checkContext(); return true; } catch { return false; }
    };
    try {
      if (reset) {
        setLoading(true);
        setLoadingMore(false);
      } else setLoadingMore(true);
      setError('');

      const skip = customSkip ?? 0;
      const limit = reset ? listReturn.top : siteConfig.timelineList.allViewPageSize;
      const items = await readMediaCards(
        characterFilter, appliedSearchQuery, skip, limit, controller.signal
      );
      if (!active()) return;

      if (reset) {
        setLoadedMediaItems(items);
      } else {
        setLoadedMediaItems(prev => [...prev, ...items]);
      }
      setHasMore(items.length === limit);
    } catch (err) {
      if (!active()) return;
      console.error('Error loading media items:', err);
      setError('Failed to load media items. Please check your connection and try again.');
    } finally {
      if (active()) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [characterFilter, appliedSearchQuery, listReturn.top]);

  useEffect(() => {
    void loadMediaItems(true);
    return () => request.current?.abort();
  }, [loadMediaItems, permissionRevision]);

  const loadMoreMediaItems = () => {
    if (error || loading || loadingMore || !hasMore) return;
    void loadMediaItems(false, visibleMediaItems.length);
  };

  return <>
    <Catalog kind="media" filter={filter} loading={loading} loadingMore={loadingMore}
      error={error} count={visibleMediaItems.length} hasMore={hasMore} onMore={loadMoreMediaItems}
      onRetry={() => void loadMediaItems(true)}
      actions={editor && <Suspense fallback={null}><MediaCreateAccess>
        <div className="tt-actions">
          <Link className="tt-button tt-primary" to="/media-library/create">Add Media Item</Link>
          <button type="button" className="tt-button" onClick={() => setShowBookImportDialog(true)}>Import Books</button>
        </div>
      </MediaCreateAccess></Suspense>}>
      {visibleMediaItems.map(item => {
        const coverUrl = getMediaCoverUrl(item);
        const title = item.Title || item.DisplayName;
        const mediaType = Array.isArray(item.MediaType) ? item.MediaType[0] : item.MediaType;
        const type = MEDIA_TYPES.find(type => type.value === mediaType?.toLowerCase())?.label || mediaType || 'Other';
        const year = item.Year && !title.includes(String(item.Year)) ? item.Year : undefined;
        return <article className="tt-card" key={item.Id}>
          <div className="tt-art">
            {(item.image && item.image.state !== 'legacy') || coverUrl
              ? <LazyImage image={item.image} src={coverUrl} alt="" />
              : <span className="tt-monogram" aria-hidden="true">{
                  title.match(/[\p{L}\p{N}]+/gu)?.slice(0, 2).map(word => Array.from(word)[0]).join('') || '·'
                }</span>}
          </div>
          <div className="tt-caption">
            <div className="tt-meta">{type}{year && ' · ' + year}</div>
            <h2><Link state={{ readerOrigin: 'library' }} onClick={listReturn.remember} to={`/media-library/${routeSegment(item.Name)}`}>{title}</Link></h2>
            {editor && <Suspense fallback={null}>
              <MediaCardActions item={item}
                onSaved={saved => setLoadedMediaItems(previous => previous.map(media => media.Id === saved.Id ? saved : media))}
                onDeleted={() => setLoadedMediaItems(previous => previous.filter(media => media.Id !== item.Id))} />
            </Suspense>}
          </div>
        </article>;
      })}
    </Catalog>
    {editor && showBookImportDialog && <Suspense fallback={<p role="status">Loading book import…</p>}>
      <MediaCreateAccess>
        <BookImportDialog isOpen onClose={() => setShowBookImportDialog(false)}
          onImportComplete={() => {
            setShowBookImportDialog(false);
            void loadMediaItems(true);
          }} />
      </MediaCreateAccess>
    </Suspense>}
  </>;
}
