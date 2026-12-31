import { routeSegment } from '../routeSegment.mjs';
import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import DOMPurify from 'dompurify';
import { useSharedAuth } from '../context/useSharedAuth';
import { getTimelines, getTimelineMediaCovers } from '../services/timelineReader';
import type { Timeline } from '../services/timelineService';
import { Link } from 'react-router-dom';
import { Catalog } from '../components/Catalog';
import { useCatalogFilter } from '../hooks/useCatalogFilter';
import { MediaCoverMontage } from '../components/MediaCoverMontage';
import { TimelineCover } from '../components/TimelineCover';
import { useListReturn } from '../hooks/useListReturn';
import { useEditorMode } from '../context/EditorMode';
import { captureOperationContext, subscribePermissions } from '../services/displayRepository';
import { siteConfig } from '../configuration';
import { timelinesPath } from '../projectPaths';
import { TIMELINE_CONTENT_TYPE } from '../contentTypes';
const PermissionContent = lazy(() => import('../components/PermissionContent').then(module => ({ default: module.PermissionContent })));

export const TimelineListPage: React.FC = () => {
  const { user, accessToken, isLoading: authLoading } = useSharedAuth();
  const editing = useEditorMode();

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [mediaCovers, setMediaCovers] = useState<Record<string, string[]>>({});
  const [sortOrder, setSortOrder] = useState<'alphabetical' | 'created_desc'>(() => {
    // Get sort order from localStorage or default to alphabetical
    const saved = localStorage.getItem('timeline-sort-order');
    return (saved === 'alphabetical' || saved === 'created_desc') ? saved : 'alphabetical';
  });
  const filter = useCatalogFilter(siteConfig.timelineList.enableAbcPagination, siteConfig.timelineList.enableAllView);
  const { query: appliedSearchQuery, letter: characterFilter } = filter;
  const canSort = !characterFilter && siteConfig.timelineList.enableAllView;
  const activeSort = canSort ? sortOrder : 'alphabetical';

  // Pagination state for the current filter
  const [loadedFilter, setLoadedFilter] = useState({ q: '', filter: 'all' });
  const [loadedTimelines, setLoadedTimelines] = useState<Timeline[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [permissionRevision, setPermissionRevision] = useState(0);
  const [reloadRevision, setReloadRevision] = useState(0);
  const currentView = useRef<{ signal: AbortSignal; enqueue: (cards: Timeline[]) => void; active: () => boolean } | null>(null);
  useEffect(() => subscribePermissions(() => {
    setLoadedTimelines([]);

    setMediaCovers({});
    setHasMore(false);
    setLoading(true);
    setPermissionRevision(value => value + 1);
  }), []);
  const visibleTimelines = useMemo(() => loadedTimelines.filter(timeline => timeline.isVisible !== false || user)
    .map(timeline => ({
      ...timeline,
      summary: timeline.description && DOMPurify.sanitize(
        timeline.description.replace(/<\/(p|div)>|<br\s*\/?>/gi, ' '),
        { RETURN_DOM_FRAGMENT: true, ALLOWED_TAGS: [], ALLOWED_ATTR: [] }
      ).textContent,
    })), [loadedTimelines, user]);
  const listReturn = useListReturn(siteConfig.timelineList.allViewPageSize, loadedTimelines.length, loading);

  const handleSortOrderChange = (newSortOrder: 'alphabetical' | 'created_desc') => {
    setSortOrder(newSortOrder);
    localStorage.setItem('timeline-sort-order', newSortOrder);
  };

  const loadMoreTimelines = async () => {
    const view = currentView.current;
    if (error || loading || loadingMore || !hasMore || !view?.active()) return;
    setLoadingMore(true);
    try {
      const timelines = await getTimelines(!!user, characterFilter, loadedTimelines.length,
        siteConfig.timelineList.allViewPageSize, activeSort, view.signal, appliedSearchQuery);
      if (!view.active()) return;
      setLoadedTimelines(previous => [...previous, ...timelines]);
      setHasMore(timelines.length === siteConfig.timelineList.allViewPageSize);
      view.enqueue(timelines);
    } catch (error) {
      if (view.active()) {
        console.error('Failed to load more timelines:', error);
        setError('Failed to load more timelines');
      }
    } finally {
      if (view.active()) setLoadingMore(false);
    }
  };

  useEffect(() => {
    if (authLoading) return;
    let disposed = false;
    const checkContext = captureOperationContext();
    const active = () => {
      if (disposed) return false;
      try { checkContext(); return true; } catch { return false; }
    };
    const controller = new AbortController();
    const enqueue = (cards: Timeline[]) => {
      void getTimelineMediaCovers(cards, controller.signal).then(covers => {
        if (active()) setMediaCovers(previous => ({ ...previous, ...covers }));
      }).catch(() => {
        if (active()) setMediaCovers(previous => ({ ...previous, ...Object.fromEntries(cards.map(card => [card.id, []])) }));
      });
    };
    currentView.current = { active, enqueue, signal: controller.signal };
    setLoading(true);
    setHasMore(false);
    setLoadingMore(false);
    setError('');
    void getTimelines(!!user, characterFilter, 0, listReturn.top, activeSort, controller.signal, appliedSearchQuery)
      .then(timelines => {
        if (!active()) return;
        setMediaCovers({});
        setLoadedFilter({ q: appliedSearchQuery, filter: characterFilter || 'all' });
        setLoadedTimelines(timelines);
        setHasMore(timelines.length === listReturn.top);
        enqueue(timelines);
      })
      .catch(error => {
        if (active()) {
          console.error('Failed to load timelines:', error);
          setError('Failed to load timelines');
        }
      })
      .finally(() => { if (active()) { setLoading(false); } });
    return () => {
      disposed = true;
      controller.abort();
      currentView.current = null;
    };
  }, [characterFilter, appliedSearchQuery, activeSort, user, accessToken, authLoading, permissionRevision, reloadRevision, listReturn.top]);

  return <Catalog kind="timeline" filter={filter} loading={loading} loadingMore={loadingMore}
    error={error} count={visibleTimelines.length} hasMore={hasMore} onMore={loadMoreTimelines}
    onRetry={() => setReloadRevision(value => value + 1)}
    sort={canSort && <select className="tt-button" value={sortOrder} aria-label="Sort by"
      onChange={event => handleSortOrderChange(event.target.value === 'created_desc' ? 'created_desc' : 'alphabetical')}>
      <option value="alphabetical">Alphabetical</option>
      <option value="created_desc">Newest first</option>
    </select>}
    actions={editing && <Suspense fallback={null}><PermissionContent fallback={null}
      operations={[{ target: timelinesPath, action: 'create', contentType: TIMELINE_CONTENT_TYPE }]}>
      <Link to="/create" className="tt-button tt-primary">Create Timeline</Link>
    </PermissionContent></Suspense>}>
    {visibleTimelines.map(timeline => {
      const pathSegment = routeSegment(timeline.name.toLowerCase());
      const managed = timeline.image && timeline.image.state !== 'legacy';
      return <article className="tt-card" data-image-retries="" key={timeline.id}>
        <Link className="tt-link" aria-label={timeline.displayName} to={`/timelines/${pathSegment}`}
          onClick={listReturn.remember} state={loadedFilter}>
          <div className="tt-art">
            {managed && timeline.image ? <TimelineCover image={timeline.image} label={timeline.displayName + ' cover'} />
              : timeline.coverImageUrl ? <img src={timeline.coverImageUrl} loading="lazy" alt="" />
              : <MediaCoverMontage coverUrls={mediaCovers[timeline.id] || []} timelineName={timeline.displayName} />}
          </div>
          <div className="tt-caption">
            <div className="tt-meta">
              {timeline.timelineType === 'publisher-series' ? 'Publisher series'
                : timeline.sort_order === 'chronological' ? 'Chronological' : 'Release order'}
              {timeline.isVisible === false && <span className="tt-label">Unlisted</span>}
            </div>
            <h2>{timeline.displayName}</h2>
            {timeline.summary && <p className="tt-summary">{timeline.summary}</p>}
          </div>
        </Link>
      </article>;
    })}
  </Catalog>;
};
