import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';
import { siteConfig } from '../configuration';
import { useEditorMode } from '../context/EditorMode';
import { useSharedAuth } from '../context/useSharedAuth';
import { subscribePermissions } from '../services/displayRepository';
import { readTimeline, readTimelineEntryPages } from '../services/timelineDetailReader';
import type { TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { TimelineEntryCard, TimelineEntryGrid, TimelineIntro, TimelineMetadata } from './TimelineDetail';
import { useTimelineBackground } from './timelineDetailDisplay';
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
  const background = useTimelineBackground();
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
      for await (const page of readTimelineEntryPages(header, signal)) {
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
    return <CombinedTimelines timeline={timeline} entries={entries} status={status} background={background} />;
  }
  return (
    <>
      <PageHeader title={timeline.displayName} subtitle="Timeline Entries" backgroundImage={background}
        overlayOpacity={siteConfig.headerOverlayOpacity}>
        <TimelineMetadata timeline={timeline} order={order} />
      </PageHeader>
      <div className="main-content" style={{ maxWidth: 1200, margin: '0 auto', padding: '0 20px 24px' }}>
        <TimelineIntro description={timeline.description} />
        <TimelineOrderControls order={order} publisherSeries={publisherSeries} />
        <CombineTimelinePicker timeline={timeline} />
        {isAuthenticated && accessToken && status === 'done' && ordered.length > 0 && (
          <div style={{ marginBottom: 16 }}>
            <button type="button" aria-expanded={showProgress} onClick={() => setShowProgress(value => !value)}
              style={{ minHeight: 44, padding: '8px 16px', background: '#2a4d8f', color: '#fff', fontSize: 16, border: 0, borderRadius: 6 }}>
              {showProgress ? 'Hide my progress' : 'My progress'}
            </button>
            {showProgress && (
              <Suspense fallback={<p role="status">Loading your progress…</p>}>
                <PersonalProgress timelineId={Number(timeline.id)} entries={ordered} />
              </Suspense>
            )}
          </div>
        )}
        {ordered.length > 0 && (
          <TimelineEntryGrid>
            {ordered.map((entry, index) => <TimelineEntryCard key={entry.id} entry={entry} rank={index + 1} />)}
          </TimelineEntryGrid>
        )}
        {status === 'loading' && <p role="status">Loading timeline entries…</p>}
        {status === 'error' && <p role="alert">Unable to load all timeline entries.</p>}
        {status === 'done' && !entries.length && <p>No entries in this timeline yet.</p>}
      </div>
    </>
  );
}
