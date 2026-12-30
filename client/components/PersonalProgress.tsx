import { useEffect, useRef, useState } from 'react';
import { occurrenceId } from '../pages/timelineOrder';
import { OccurrenceList } from '../pages/Reader';
import { environment } from '../configuration';
import { useSharedAuth } from '../context/useSharedAuth';
import { sessionToken } from '../services/displayRepository';
import { nativeRequest } from '../services/nativeApi';
// The lazy editor adapter connects native requests to the shared SNAuth token.
import '../services/sensenet';
import type { TimelineEntry } from '../services/timelineEntryService';

type Props = { timelineId: number; entries: TimelineEntry[] };
type Mark = { entryId: number; status: 'watched' | 'read' | null; completedAt: string | null; rating: number | null };
type Progress = { timelineId: number; version: number; items: Mark[]; completed: number; total: number };

export default function PersonalProgress(props: Props) {
  const { isAuthenticated, accessToken, isLoading } = useSharedAuth();
  if (isLoading || !isAuthenticated || !accessToken || sessionToken() !== accessToken) return <OccurrenceList entries={props.entries} />;
  return <ProgressPanel key={props.timelineId} {...props} />;
}

function ProgressPanel({ timelineId, entries }: Props) {
  const [progress, setProgress] = useState<Progress>();
  const [selected, setSelected] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const request = useRef<AbortController>();
  const path = `/progress/${timelineId}`;

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    void nativeRequest<Progress>(path, { signal }).then(result => {
      if (!signal.aborted) setProgress(result);
    }).catch(() => {
      if (!signal.aborted) setError('Could not load your progress.');
    });
    return () => controller.abort();
  }, [path, reload]);

  const list = <OccurrenceList entries={entries} />;

  if (error) return (
    <><p role="alert">{error}{' '}
      <button className="tt-button" onClick={() => { setError(''); setProgress(undefined); setReload(value => value + 1); }}>
        Reload progress
      </button>
    </p>{list}</>
  );
  if (!progress) return <><p role="status">Loading your progress…</p>{list}</>;
  const marks = new Map(progress.items.map(item => [item.entryId, item]));
  const ids = new Set(entries.map(entry => Number(entry.id)));
  if (progress.timelineId !== timelineId || progress.total !== entries.length || progress.items.some(item => !ids.has(item.entryId))) {
    return <><p role="alert">This timeline changed. Refresh the page to update the list.</p>{list}</>;
  }
  const next = entries.find(entry => !marks.get(Number(entry.id))?.status);
  const entry = entries.find(item => Number(item.id) === selected) ?? next ?? entries[0];
  if (!entry) return null;
  const entryId = Number(entry.id);
  const mark = marks.get(entryId);
  const label = (item: TimelineEntry) => item.mediaItem?.DisplayName || item.displayName || 'Untitled';

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const controller = request.current;
    if (!controller || saving || !environment.writable || controller.signal.aborted) return;
    const values = new FormData(event.currentTarget);
    const change = { entryId, status: values.get('status') || null, rating: Number(values.get('rating')) || null };
    setSaving(true);
    try {
      const result = await nativeRequest<Progress>(path, {
        method: 'POST', signal: controller.signal,
        body: JSON.stringify({ expectedVersion: progress.version, changes: [change] }),
      });
      if (!controller.signal.aborted) {
        setSelected(entryId);
        setProgress(result);
      }
    } catch {
      if (!controller.signal.aborted) setError('Could not confirm your save. Reload to check your latest progress.');
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  };

  const form = <form key={entryId + '-' + progress.version} onSubmit={save} className="tt-mark-form">
    <label>Completion
      <select name="status" defaultValue={mark?.status || ''} disabled={saving || !environment.writable}>
        <option value="">Not completed</option>
        <option value="watched">Watched</option>
        <option value="read">Read</option>
      </select>
    </label>
    <label>My rating
      <select name="rating" defaultValue={mark?.rating ?? ''} disabled={saving || !environment.writable}>
        <option value="">Unrated</option>
        {[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} / 5</option>)}
      </select>
    </label>
    {environment.writable && <button type="submit" disabled={saving} className="tt-button tt-primary">
      {saving ? 'Saving…' : 'Save progress'}
    </button>}
    {mark?.completedAt && <span>Completed on {new Date(mark.completedAt).toLocaleDateString()}</span>}
  </form>;

  return <>
    <section className="tt-progress" aria-label="Personal progress">
      <div role="status">
        <strong>{progress.completed} of {progress.total} completed</strong>
        {next ? <> · Up next in this order: {entries.indexOf(next) + 1}. {label(next)}</> : ' · Finished'}
      </div>
      {next && <button className="tt-button" disabled={saving} onClick={() => {
        setSelected(Number(next.id));
        const row = document.getElementById(occurrenceId(next));
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: 'center' });
      }}>Resume</button>}
    </section>
    <OccurrenceList entries={entries} progress={(item, index) => {
      const current = marks.get(Number(item.id));
      return <>
        <button type="button" className="tt-text" disabled={saving} aria-expanded={item === entry}
          aria-label={'Progress for ' + label(item) + ', entry ' + (index + 1)}
          onClick={() => setSelected(Number(item.id))}>
          {current?.status === 'read' ? '✓ Read' : current?.status === 'watched' ? '✓ Watched' : 'Not completed'}
          {current?.rating ? ' · ' + current.rating + '/5' : ''}
        </button>
        {item === entry && form}
      </>;
    }} />
  </>;
}
