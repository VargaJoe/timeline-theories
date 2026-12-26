import { lazy, Suspense, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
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

const TimelineEditorPage = lazy(() => import('./TimelineEditorPage'));

export function TimelineViewPage() {
  const { id } = useParams();
  const editing = useEditorMode();
  const { isLoading } = useSharedAuth();
  const [generation, setGeneration] = useState(0);
  useEffect(() => subscribePermissions(() => setGeneration(value => value + 1)), []);

  if (isLoading) return <p role="status">Loading timeline…</p>;
  if (!id || /[/\\?#]/.test(id) || id === '.' || id === '..') return <TimelineUnavailable />;
  if (editing) {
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
      <Link to="/timelines">← Back to Timelines</Link>
    </div>
  );
}

function TimelineReader({ name }: { name: string }) {
  const background = useTimelineBackground();
  const [timeline, setTimeline] = useState<Timeline>();
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [status, setStatus] = useState<'loading' | 'done' | 'error'>('loading');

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
  return (
    <>
      <PageHeader title={timeline.displayName} subtitle="Timeline Entries" backgroundImage={background}
        overlayOpacity={siteConfig.headerOverlayOpacity}>
        <TimelineMetadata timeline={timeline} />
      </PageHeader>
      <div className="main-content" style={{ maxWidth: 1200, margin: '0 auto', padding: '0 20px 24px' }}>
        <TimelineIntro description={timeline.description} />
        {entries.length > 0 && (
          <TimelineEntryGrid>
            {entries.map(entry => <TimelineEntryCard key={entry.id} entry={entry} />)}
          </TimelineEntryGrid>
        )}
        {status === 'loading' && <p role="status">Loading timeline entries…</p>}
        {status === 'error' && <p role="alert">Unable to load all timeline entries.</p>}
        {status === 'done' && !entries.length && <p>No entries in this timeline yet.</p>}
      </div>
    </>
  );
}
