import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/PageHeader';
import { siteConfig } from '../configuration';
import { useEditorMode } from '../context/EditorMode';
import { combineTimelines, combinedLink, combinedSettings, combinedSource, type TimelineSource } from '../domain/combined-timelines.mjs';
import { routeSegment } from '../routeSegment.mjs';
import { readTimeline, readTimelineEntryPages } from '../services/timelineDetailReader';
import type { TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { TimelineEntryCard, TimelineEntryGrid } from './TimelineDetail';
import { BackToTimelines, TimelineOrderControls } from './TimelineNavigation';

interface CombinedProps extends TimelineSource {
  status: 'loading' | 'done' | 'error';
  background?: string;
}

function SourceLink({ timeline }: { timeline: Timeline }) {
  const { state } = useLocation();
  return (
    <Link state={state} to={`/timelines/${routeSegment(timeline.name)}`} style={{ color: '#234d85', overflowWrap: 'anywhere' }}>
      {timeline.displayName}
    </Link>
  );
}

export function CombinedTimelines(props: CombinedProps) {
  const [params] = useSearchParams();
  let name: string;
  try {
    name = combinedSource(props.timeline.name, params);
  } catch {
    return <Unavailable timeline={props.timeline} />;
  }
  // Discard all previous results immediately when the second source changes.
  return <CombinedReader key={name} {...props} name={name} />;
}

function Unavailable({ timeline }: { timeline: Timeline }) {
  return (
    <div style={{ padding: 24 }}>
      <p role="alert">Could not combine these timelines. Choose two different timelines you can read.</p>
      <SourceLink timeline={timeline} /> · <BackToTimelines />
    </div>
  );
}

function CombinedReader({ timeline, entries, status, name, background }: CombinedProps & { name: string }) {
  const [second, setSecond] = useState<TimelineSource | null>();
  const [params, setParams] = useSearchParams();
  const { state } = useLocation();
  const editing = useEditorMode();
  const { order, arc, hideOptional } = combinedSettings(params);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const source = await readTimeline(name, signal);
      if (source.id === timeline.id) throw new Error('Duplicate timeline.');
      const rows: TimelineEntry[] = [];
      for await (const page of readTimelineEntryPages(source, signal)) rows.push(...page);
      if (!signal.aborted) setSecond({ timeline: source, entries: rows });
    }
    void load().catch(() => { if (!signal.aborted) setSecond(null); });
    return () => controller.abort();
  }, [name, timeline.id]);

  const view = useMemo(() => status === 'done' && second
    ? combineTimelines([{ timeline, entries }, second], { order, arc, hideOptional }) : null,
  [timeline, entries, second, status, order, arc, hideOptional]);
  if (status === 'error' || second === null) return <Unavailable timeline={timeline} />;
  if (!view || !second) return <p role="status">Loading both timelines…</p>;

  function filter(key: 'arc' | 'optional', value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true, state });
  }
  const controls = {
    order, publisherSeries: false,
    shareUrl: combinedLink(window.location.href, second.timeline.name, { order, arc, hideOptional }),
  };
  return (
    <>
      <PageHeader title="Combined timelines" subtitle={timeline.displayName + ' + ' + second.timeline.displayName}
        backgroundImage={background} overlayOpacity={siteConfig.headerOverlayOpacity} />
      <div className="main-content" style={{ maxWidth: 1200, margin: '0 auto', padding: '0 20px 24px' }}>
        <BackToTimelines />
        <p>Source 1 · <SourceLink timeline={timeline} /> &nbsp; Source 2 · <SourceLink timeline={second.timeline} /></p>
        {editing && <p role="status">Open a source timeline to edit it. This combined view is read-only.</p>}
        <TimelineOrderControls {...controls} />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center', marginBottom: 24 }}>
          <label style={{ minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, color: '#234d85', fontWeight: 600 }}>
            Arc
            <select value={arc} onChange={event => filter('arc', event.target.value)}
              style={{ minWidth: 0, minHeight: 44, padding: '8px 14px', borderRadius: 8, font: 'inherit',
                background: 'white', color: 'inherit', border: '1px solid #90a5bc' }}>
              <option value="">All arcs</option>
              {arc && !view.arcs.includes(arc) && <option value={arc}>{arc} (unavailable)</option>}
              {view.arcs.map(value => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44, cursor: 'pointer' }}>
            <input type="checkbox" checked={hideOptional} style={{ width: 20, height: 20 }}
              onChange={event => filter('optional', event.target.checked ? 'hide' : '')} />
            Hide optional entries
          </label>
          <span role="status">{view.items.length} of {view.total} entries</span>
        </div>
        {!view.items.length && <p>No entries match this view.</p>}
        <TimelineEntryGrid>
          {view.items.map(({ entry, source, media, arc: group, optional }, index) => (
            <TimelineEntryCard key={source.id + ':' + entry.id} entry={entry} rank={index + 1}>
              <div style={{ width: '100%', padding: '12px 12px 0 64px', boxSizing: 'border-box', fontSize: 14,
                lineHeight: 1.45, color: '#405575', overflowWrap: 'anywhere' }}>
                <div>{source.id === timeline.id ? '1' : '2'} · <SourceLink timeline={source} /></div>
                {[media?.MediaType, group, optional && 'Optional'].filter(Boolean).join(' · ')}
              </div>
            </TimelineEntryCard>
          ))}
        </TimelineEntryGrid>
      </div>
    </>
  );
}
