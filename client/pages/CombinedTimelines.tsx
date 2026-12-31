import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useEditorMode } from '../context/EditorMode';
import { combineTimelines, combinedLink, combinedSettings, combinedSource, type TimelineSource } from '../domain/combined-timelines.mjs';
import { routeSegment } from '../routeSegment.mjs';
import { readTimeline, readTimelineEntryPages } from '../services/timelineDetailReader';
import type { TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { OccurrenceList } from './Reader';
import { BackToTimelines, TimelineOrderControls } from './TimelineNavigation';

interface CombinedProps extends TimelineSource {
  status: 'loading' | 'done' | 'error';
}

function SourceLink({ timeline }: { timeline: Timeline }) {
  const { state } = useLocation();
  return (
    <Link state={{ ...state, fromCombined: true }} to={`/timelines/${routeSegment(timeline.name)}`}>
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

function CombinedReader({ timeline, entries, status, name }: CombinedProps & { name: string }) {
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
  const sources = [timeline, second.timeline];
  return <div className="tt-catalog tt-reader">
    <div className="tt-reading">
      <BackToTimelines />
      <header className="tt-combined">
        <div className="tt-meta">Read-only</div>
        <h1>Combined timelines</h1>
        <div className="tt-sources">
          {sources.map((item, index) => <span className="tt-source" key={item.id}>
            {index + 1} · <SourceLink timeline={item} />
          </span>)}
        </div>
      </header>
      {editing && <p role="status">Open a source timeline to edit it. This combined view is read-only.</p>}
      <div className="tt-view">
        <TimelineOrderControls {...controls} />
        {(view.arcs.length > 0 || arc) && <label>Arc
          <select value={arc} onChange={event => filter('arc', event.target.value)}>
            <option value="">All arcs</option>
            {arc && !view.arcs.includes(arc) && <option value={arc}>{arc} (unavailable)</option>}
            {view.arcs.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>}
        <label>
          <input type="checkbox" checked={hideOptional}
            onChange={event => filter('optional', event.target.checked ? 'hide' : '')} />
          Hide optional entries
        </label>
        <span role="status">{view.items.length} of {view.total} entries</span>
      </div>
      {!view.items.length && <p>No entries match this view.</p>}
      <OccurrenceList entries={view.items.map(item => item.entry)} source={index => {
        const { source } = view.items[index];
        return <span className="tt-source">{source.id === timeline.id ? '1' : '2'} · <SourceLink timeline={source} /></span>;
      }} />
    </div>
  </div>;
}
