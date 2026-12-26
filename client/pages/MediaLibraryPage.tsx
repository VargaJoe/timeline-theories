import { routeSegment } from '../routeSegment.mjs';
import { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { useListReturn } from '../hooks/useListReturn';
import { Link, useSearchParams } from 'react-router-dom';
import { readMediaCards, getMediaCoverUrl, type MediaCard } from '../services/mediaReader';
import { useEditorMode } from '../context/EditorMode';
import { PageHeader } from '../components/PageHeader';
import { CollectionPlaceholder } from '../components/CollectionPlaceholder';
import { LazyImage } from '../components/LazyImage';
import { siteConfig } from '../configuration';
import { loadBackgroundImage, captureOperationContext, subscribePermissions } from '../services/displayRepository';

const MediaCreateAccess = lazy(() => import('../components/MediaEditorActions').then(module => ({ default: module.MediaCreateAccess })));
const MediaCardActions = lazy(() => import('../components/MediaEditorActions').then(module => ({ default: module.MediaCardActions })));
const BookImportDialog = lazy(() => import('../components/BookImportDialog').then(module => ({ default: module.BookImportDialog })));

// Media types from MediaItem content type definition (see deployment/contenttypes/MediaItem.xml)
const MEDIA_TYPES = [
  { value: 'movie', label: 'Movie' },
  { value: 'tvepisode', label: 'TV Episode' },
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
  const [backgroundImageUrl, setBackgroundImageUrl] = useState<string | null>(null);

  // ABC pagination state
  const [params, setParams] = useSearchParams();
  const appliedSearchQuery = params.get('q') || '';
  const filter = params.get('filter')?.toLowerCase();
  const characterFilter = appliedSearchQuery || filter === 'all' ? '' : filter && /^[a-z#]$/.test(filter) ? filter : 'a';
  const [visibleMediaItems, setLoadedMediaItems] = useState<MediaCard[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [permissionRevision, setPermissionRevision] = useState(0);

  // Search state
  const [searchQuery, setSearchQuery] = useState(appliedSearchQuery);
  useEffect(() => setSearchQuery(appliedSearchQuery), [appliedSearchQuery]);
  const listReturn = useListReturn(siteConfig.timelineList.allViewPageSize, visibleMediaItems.length, loading);

  const [showBookImportDialog, setShowBookImportDialog] = useState(false);
  useEffect(() => { if (!editor) setShowBookImportDialog(false); }, [editor]);
  useEffect(() => subscribePermissions(() => {
    request.current?.abort();
    setLoadedMediaItems([]);
    setBackgroundImageUrl(null);
    setShowBookImportDialog(false);
    setHasMore(false);
    setLoading(true);
    setPermissionRevision(value => value + 1);
  }), []);

  useEffect(() => {
    let active = true;
    void loadBackgroundImage(siteConfig.headerBackgroundImagePath).then(url => {
      if (active) setBackgroundImageUrl(url);
    }).catch(() => { if (active) setBackgroundImageUrl(null); });
    return () => { active = false; };
  }, [permissionRevision]);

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

  const handleCharacterFilterChange = (character: string) => {
    if (character === characterFilter && appliedSearchQuery === '') return;
    setLoading(true);
    setParams(new URLSearchParams({ filter: character || 'all' }));
    setSearchQuery('');
    setLoadingMore(false);
  };

  const handleSearch = () => {
    if (appliedSearchQuery === searchQuery && characterFilter === '') return;
    setLoading(true);
    setParams(new URLSearchParams(searchQuery ? { q: searchQuery } : { filter: 'all' }));
    setLoadingMore(false);
  };

  const handleSearchKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSearch();
    }
  };

  const formatDate = (dateString: string) => {
    try {
      return new Date(dateString).toLocaleDateString();
    } catch {
      return dateString;
    }
  };

  const getExternalLinks = (externalLinksJson?: string) => {
    if (!externalLinksJson) return {};
    try {
      return JSON.parse(externalLinksJson);
    } catch {
      return { url: externalLinksJson };
    }
  };

  return (
    <>
      <PageHeader
        title="Media Library"
        subtitle={editor ? "Browse and manage your global media collection." : "Browse the media collection."}
        backgroundImage={backgroundImageUrl || undefined}
        overlayOpacity={siteConfig.headerOverlayOpacity}
      >
        {editor && <Suspense fallback={null}><MediaCreateAccess>
            <Link
              to="/media-library/create"
              style={{
                background: '#2a4d8f',
                color: 'white',
                textDecoration: 'none',
                padding: '12px 24px',
                borderRadius: 6,
                fontWeight: 500,
                display: 'inline-block',
                boxShadow: '0 2px 4px rgba(0,0,0,0.08)',
                marginTop: 8
              }}
            >
              Add Media Item
            </Link>
            <button
              onClick={() => setShowBookImportDialog(true)}
              style={{
                background: '#28a745',
                color: 'white',
                border: 'none',
                padding: '12px 24px',
                borderRadius: 6,
                fontWeight: 500,
                display: 'inline-block',
                boxShadow: '0 2px 4px rgba(0,0,0,0.08)',
                marginTop: 8,
                marginLeft: 12,
                cursor: 'pointer'
              }}
            >
              Import Books
            </button>
            <span style={{ color: '#fff', marginLeft: 16, fontWeight: 400 }}>
              or <Link to="/media-library/create" style={{ color: '#fff', fontWeight: 500, textDecoration: 'underline' }}>add a new item</Link>.
            </span>
        </MediaCreateAccess></Suspense>}
      </PageHeader>
      <div style={{ maxWidth: 1200, margin: '0 auto', padding: 20 }}>

      {/* Search and ABC Navigation */}
      <div style={{
        background: '#fff',
        border: '1px solid #e9ecef',
        borderRadius: 12,
        padding: 24,
        marginBottom: 24,
        boxShadow: '0 2px 4px rgba(0,0,0,0.05)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 24, flexWrap: 'wrap', marginBottom: 16 }}>
          {/* ABC Navigation */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 500, color: '#495057', marginRight: 8 }}>Browse:</span>
            {['#', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z'].map(char => (
              <button
                key={char}
                onClick={() => handleCharacterFilterChange(char.toLowerCase())}
                style={{
                  background: characterFilter === char.toLowerCase() ? '#2a4d8f' : '#f8f9fa',
                  color: characterFilter === char.toLowerCase() ? '#fff' : '#495057',
                  border: characterFilter === char.toLowerCase() ? '1px solid #2a4d8f' : '1px solid #e9ecef',
                  borderRadius: 6,
                  padding: '6px 10px',
                  fontSize: 14,
                  fontWeight: 500,
                  cursor: 'pointer',
                  transition: 'all 0.2s',
                  minWidth: 32,
                  textAlign: 'center'
                }}
              >
                {char}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div style={{ flex: 1 }}>
            <label style={{ display: 'block', fontSize: 14, fontWeight: 500, color: '#495057', marginBottom: 8 }}>Search</label>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyPress={handleSearchKeyPress}
              style={{
                width: '100%',
                padding: '8px 12px',
                border: '1px solid #ced4da',
                borderRadius: 6,
                fontSize: 14,
                outline: 'none'
              }}
              placeholder="Search titles, descriptions..."
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'end', gap: 8 }}>
            <button
              onClick={handleSearch}
              disabled={loading}
              style={{
                background: loading ? '#f1f5f9' : '#2a4d8f',
                color: loading ? '#94a3b8' : '#fff',
                border: 'none',
                borderRadius: 6,
                padding: '8px 16px',
                cursor: loading ? 'not-allowed' : 'pointer',
                fontSize: 14,
                fontWeight: 500
              }}
            >
              Search
            </button>
            {(appliedSearchQuery || characterFilter) && (
              <button
                onClick={() => {
                  handleCharacterFilterChange('a');
                  setSearchQuery('');
                }}
                disabled={loading}
                style={{
                  background: loading ? '#f1f5f9' : '#f8f9fa',
                  color: loading ? '#94a3b8' : '#495057',
                  border: '1px solid #e9ecef',
                  borderRadius: 6,
                  padding: '8px 16px',
                  cursor: loading ? 'not-allowed' : 'pointer',
                  fontSize: 14,
                  fontWeight: 500
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Error Message */}
      {error && (
        <div style={{
          background: '#fef2f2',
          border: '1px solid #fecaca',
          borderRadius: 6,
          padding: 16,
          marginBottom: 24,
          color: '#dc2626'
        }}>
          {error}
        </div>
      )}

      <div aria-label="Media items" aria-busy={loading}>
      <div role="status" style={{ minHeight: 24, marginBottom: 8, color: '#52627a', fontSize: 14 }}>
        {loading ? (visibleMediaItems.length ? 'Updating media library…' : 'Loading media library…') : ''}
      </div>
      {visibleMediaItems.length === 0 && loading ? <CollectionPlaceholder kind="media" />
      : visibleMediaItems.length === 0 && error ? null
      : visibleMediaItems.length === 0 ? (
        <div style={{
          background: '#f8f9fa',
          border: '1px solid #e9ecef',
          borderRadius: 12,
          padding: 40,
          textAlign: 'center'
        }}>
          <h3 style={{ marginBottom: 16, color: '#495057', fontSize: 18, fontWeight: 600 }}>No media items found</h3>
          <p style={{ color: '#6c757d', marginBottom: 24 }}>
            {!editor || appliedSearchQuery || characterFilter !== 'a'
              ? 'Try adjusting your search criteria.' 
              : 'Get started by adding your first media item.'}
          </p>
          {editor && <Suspense fallback={null}><MediaCreateAccess>
            <Link 
              to="/media-library/create"
              style={{
                background: '#2a4d8f',
                color: 'white',
                textDecoration: 'none',
                padding: '12px 24px',
                borderRadius: 6,
                fontWeight: 500,
                display: 'inline-block'
              }}
            >
              Add Media Item
            </Link>
          </MediaCreateAccess></Suspense>}
        </div>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 20, opacity: loading ? 0.65 : 1, transition: 'opacity 120ms ease' }}>
            {visibleMediaItems.map((item) => {
              const externalLinks = getExternalLinks(item.ExternalLinks);
              const coverUrl = getMediaCoverUrl(item);
              return (
                <div key={item.Id}>
                  <div style={{ background: '#fff', borderRadius: 16, boxShadow: '0 2px 8px rgba(42,77,143,0.10)', overflow: 'hidden', display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 320, border: '1px solid #e9ecef', transition: 'box-shadow 0.2s', position: 'relative' }}>
                    {/* Cover image top, portrait aspect ratio */}
                    {((item.image && item.image.state !== 'legacy') || coverUrl) && (
                      <LazyImage
                        image={item.image}
                        src={coverUrl}
                        alt={item.DisplayName + ' cover'}
                        style={{
                          width: 120,
                          height: 180,
                          objectFit: 'cover',
                          borderTopLeftRadius: 16,
                          borderTopRightRadius: 16,
                          borderBottomLeftRadius: 0,
                          borderBottomRightRadius: 0,
                          boxShadow: '0 2px 8px rgba(42,77,143,0.10)',
                          background: '#f8f9fa',
                          marginBottom: 0
                        }}
                        onError={e => (e.currentTarget.style.display = 'none')}
                      />
                    )}
                    <div style={{ padding: '16px 12px 12px 12px', width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                      <h3 style={{
                        marginBottom: 6,
                        color: '#2a4d8f',
                        fontSize: 16,
                        fontWeight: 700,
                        textAlign: 'center',
                        marginTop: 0,
                        wordBreak: 'break-word',
                        lineHeight: 1.2
                      }}>
                        <Link onClick={listReturn.remember} to={`/media-library/${routeSegment(item.Name)}`} style={{ color: 'inherit', textDecoration: 'none' }}>
                          <span aria-hidden style={{ position: 'absolute', inset: 0 }} />
                          {item.Title || item.DisplayName}
                        </Link>
                      </h3>
                      <div style={{ display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                        <span style={{
                          background: '#e3f2fd',
                          color: '#1976d2',
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontSize: 12,
                        fontWeight: 500
                      }}>
                        {(() => {
                          const mt = item.MediaType;
                          const found = MEDIA_TYPES.find(t => t.value === mt.toLowerCase());
                          return found ? found.label : mt;
                        })()}
                      </span>
                      {item.Genre && (
                        <span style={{
                          background: '#f3e5f5',
                          color: '#7b1fa2',
                          padding: '2px 8px',
                          borderRadius: 4,
                          fontSize: 12,
                          fontWeight: 500
                        }}>
                          {item.Genre}
                        </span>
                      )}
                    </div>
                    {item.Year && (
                      <div style={{ fontSize: 14, color: '#666', marginBottom: 8, textAlign: 'center' }}>
                        {item.Year}
                      </div>
                    )}
                    {/* Description, if present, below title */}
                    {item.Description && (
                      <div style={{ fontSize: 13, color: '#444', marginBottom: 8, textAlign: 'center', maxHeight: 48, overflow: 'hidden', textOverflow: 'ellipsis', lineHeight: 1.3 }}>
                        {item.Description}
                      </div>
                    )}
                    {/* External Links */}
                    {Object.keys(externalLinks).length > 0 && (
                      <div style={{ marginBottom: 8, width: '100%' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, justifyContent: 'center' }}>
                          {Object.entries(externalLinks).slice(0, 2).map(([key, url]) => (
                            <a
                              key={key}
                              href={url as string}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{
                                position: 'relative',
                                color: '#2a4d8f',
                                fontSize: 12,
                                textDecoration: 'none',
                                background: '#f8f9fa',
                                padding: '2px 6px',
                                borderRadius: 3,
                                border: '1px solid #e9ecef'
                              }}
                            >
                              {key === 'url' ? 'Link' : key}
                            </a>
                          ))}
                        </div>
                      </div>
                    )}
                    {editor && <Suspense fallback={null}>
                      <MediaCardActions item={item}
                        onSaved={saved => setLoadedMediaItems(previous => previous.map(media => media.Id === saved.Id ? saved : media))}
                        onDeleted={() => setLoadedMediaItems(previous => previous.filter(media => media.Id !== item.Id))} />
                    </Suspense>}
                    <div style={{ fontSize: 12, color: '#999', marginTop: 'auto', width: '100%', textAlign: 'center' }}>
                      Added {formatDate(item.CreationDate)}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
          </div>

          {/* Load More Button */}
          {hasMore && (
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: 32 }}>
              <button
                onClick={loadMoreMediaItems}
                disabled={!!error || loading || loadingMore}
                style={{
                  background: loadingMore ? '#f1f5f9' : '#2a4d8f',
                  color: loadingMore ? '#94a3b8' : '#fff',
                  border: 'none',
                  borderRadius: 6,
                  padding: '12px 24px',
                  cursor: loadingMore ? 'not-allowed' : 'pointer',
                  fontSize: 14,
                  fontWeight: 500,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8
                }}
              >
                {loadingMore ? (
                  <>
                    <div style={{ width: 16, height: 16, border: '2px solid #94a3b8', borderTop: '2px solid transparent', borderRadius: '50%', animation: 'spin 1s linear infinite' }}></div>
                    Loading...
                  </>
                ) : (
                  'Load More'
                )}
              </button>
            </div>
          )}
        </>
      )}
      </div>
      </div>

      {editor && showBookImportDialog && <Suspense fallback={<p role="status">Loading book import…</p>}>
        <MediaCreateAccess>
          <BookImportDialog isOpen onClose={() => setShowBookImportDialog(false)}
            onImportComplete={() => {
              setShowBookImportDialog(false);
              void loadMediaItems(true);
            }} />
        </MediaCreateAccess>
      </Suspense>}
    </>
  );
}
