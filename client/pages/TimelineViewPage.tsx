import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { useEditorMode } from '../context/EditorMode';
import { useSharedAuth } from '../context/useSharedAuth';
import { subscribePermissions } from '../services/displayRepository';
import { readTimeline, readTimelineEntryPages } from '../services/timelineDetailReader';
import type { TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { Description } from './TimelineDetail';
import { OccurrenceList, ReaderCover } from './Reader';
import { BackToTimelines, TimelineOrderControls } from './TimelineNavigation';
import { resolveOrder, visibleEntries } from './timelineOrder';
import { CombinedTimelines } from './CombinedTimelines';
import { CombineTimelinePicker } from './CombineTimelinePicker';

const PersonalProgress = lazy(() => import('../components/PersonalProgress'));
const TimelineEditorPage = lazy(() => import('./TimelineEditorPage'));

export function TimelineViewPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const editing = useEditorMode();
  const { isLoading } = useSharedAuth();
  const [generation, setGeneration] = useState(0);
  useEffect(() => subscribePermissions(() => setGeneration(value => value + 1)), []);

  if (isLoading) return <p role="status">Loading timeline…</p>;
  if (!id || /[/\\?#]/.test(id) || id === '.' || id === '..') return <TimelineUnavailable />;
  if (editing && !params.has('with')) {
    return (
      <Suspense fallback={<p role="status">Loading timeline editor…</p>}>
        <TimelineEditorPage key={id} />
      </Suspense>
    );
  }
  // The app remounts routes on identity changes. Also discard pages on
  // permission invalidation and on navigation within the same route.
  return <TimelineReader key={JSON.stringify([id, generation])} name={id} />;
}

function TimelineUnavailable() {
  return (
    <div style={{ padding: 24, textAlign: 'center' }}>
      <p role="alert">This timeline is unavailable.</p>
      <BackToTimelines />
    </div>
  );
}

function TimelineReader({ name }: { name: string }) {
  const [cover, setCover] = useState<Timeline['image']>();
  const { isAuthenticated, accessToken } = useSharedAuth();
  const [showProgress, setShowProgress] = useState(false);
  const [timeline, setTimeline] = useState<Timeline>();
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [status, setStatus] = useState<'loading' | 'done' | 'error'>('loading');
  const [params] = useSearchParams();
  const publisherSeries = timeline?.timelineType === 'publisher-series';
  const order = resolveOrder(params.get('order'), publisherSeries);
  const combined = params.has('with');
  const ordered = useMemo(() => combined ? [] : visibleEntries(entries, order, publisherSeries, status === 'done'),
    [combined, entries, order, publisherSeries, status]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const header = await readTimeline(name, signal);
      if (signal.aborted) return;
      setTimeline(header);
      for await (const page of readTimelineEntryPages(header, signal, setCover)) {
        if (signal.aborted) return;
        setEntries(previous => previous.concat(page));
      }
      if (!signal.aborted) setStatus('done');
    }
    void load().catch(() => { if (!signal.aborted) setStatus('error'); });
    return () => controller.abort();
  }, [name]);

  if (!timeline) {
    return status === 'error' ? <TimelineUnavailable /> : <p role="status">Loading timeline…</p>;
  }
  if (combined) {
    return <CombinedTimelines timeline={timeline} entries={entries} status={status} />;
  }
  const list = <OccurrenceList entries={ordered} />;
  const progressAvailable = isAuthenticated && !!accessToken && status === 'done' && ordered.length > 0;
  return (
    <div className="tt-catalog tt-reader">
      <div className="tt-reading">
        <BackToTimelines />
        <header className="tt-intro">
          <ReaderCover timeline={{ ...timeline, image: cover }} entries={entries} />
          <div>
            <div className="tt-meta">
              {publisherSeries ? 'Publisher series' : 'Timeline'}
              {status === 'done' && <span>{entries.length} {entries.length === 1 ? 'entry' : 'entries'}</span>}
            </div>
            <h1>{timeline.displayName}</h1>
            {timeline.description && <Description text={timeline.description} compact />}
          </div>
        </header>
        <div className="tt-view">
          <TimelineOrderControls order={order} publisherSeries={publisherSeries} />
          {progressAvailable && <button className="tt-button tt-primary" type="button" aria-expanded={showProgress}
            onClick={() => setShowProgress(value => !value)}>
            {showProgress ? 'Hide my progress' : 'My progress'}
          </button>}
          <CombineTimelinePicker timeline={timeline} />
        </div>
        {progressAvailable && showProgress
          ? <Suspense fallback={list}><PersonalProgress timelineId={Number(timeline.id)} entries={ordered} /></Suspense>
          : list}
        {status === 'loading' && <p role="status">Loading timeline entries…</p>}
        {status === 'error' && <p role="alert">Unable to load all timeline entries.</p>}
        {status === 'done' && !entries.length && <p>No entries in this timeline yet.</p>}
      </div>
    </div>
  );
}
