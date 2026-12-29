import { useEffect, useState } from 'react';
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
const control = { minHeight: 44, padding: '6px 10px', maxWidth: '100%', fontSize: 16, borderRadius: 6 };

export default function PersonalProgress(props: Props) {
  const { isAuthenticated, accessToken, isLoading } = useSharedAuth();
  if (isLoading || !isAuthenticated || !accessToken || sessionToken() !== accessToken) return null;
  return <ProgressPanel key={props.timelineId} {...props} />;
}

function ProgressPanel({ timelineId, entries }: Props) {
  const [progress, setProgress] = useState<Progress>();
  const [selected, setSelected] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [controller] = useState(() => new AbortController());
  const path = `/progress/${timelineId}`;

  useEffect(() => () => controller.abort(), [controller]);
  useEffect(() => {
    const { signal } = controller;
    void nativeRequest<Progress>(path, { signal }).then(result => {
      if (!signal.aborted) setProgress(result);
    }).catch(() => {
      if (!signal.aborted) setError('Could not load your progress.');
    });
  }, [path, reload, controller]);

  if (error) return (
    <p role="alert">{error}{' '}
      <button style={control} onClick={() => { setError(''); setProgress(undefined); setReload(value => value + 1); }}>
        Reload progress
      </button>
    </p>
  );
  if (!progress) return <p role="status">Loading your progress…</p>;
  const marks = new Map(progress.items.map(item => [item.entryId, item]));
  const ids = new Set(entries.map(entry => Number(entry.id)));
  if (progress.timelineId !== timelineId || progress.total !== entries.length || progress.items.some(item => !ids.has(item.entryId))) {
    return <p role="alert">This timeline changed. Refresh the page to update the list.</p>;
  }
  const next = entries.find(entry => !marks.get(Number(entry.id))?.status);
  const entry = entries.find(item => Number(item.id) === selected) ?? next ?? entries[0];
  if (!entry) return null;
  const entryId = Number(entry.id);
  const mark = marks.get(entryId);
  const label = (item: TimelineEntry) => item.mediaItem?.DisplayName || item.displayName || 'Untitled';

  const save = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !environment.writable || controller.signal.aborted) return;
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

  return (
    <section aria-label="Personal progress" style={{ background: '#f1f5fb', borderRadius: 12, padding: 16, margin: '12px 0 24px', overflowWrap: 'anywhere' }}>
      <div role="status">
        <strong>{progress.completed} of {progress.total} completed</strong>
        {next ? <> · Up next in this order: {entries.indexOf(next) + 1}. {label(next)}{' '}
          {next !== entry && <button style={control} disabled={saving} onClick={() => setSelected(Number(next.id))}>Resume</button>}
        </> : ' · Finished'}
      </div>
      <label style={{ display: 'block', margin: '12px 0' }}>
        Occurrence
        <select style={{ ...control, display: 'block', width: '100%' }} value={entry.id} disabled={saving}
          onChange={event => setSelected(Number(event.target.value))}>
          {entries.map((item, index) => (
            <option key={item.id} value={item.id}>
              {index + 1}. {label(item)}{marks.get(Number(item.id))?.status ? ' ✓' : ''}
            </option>
          ))}
        </select>
      </label>
      <form key={entryId + '-' + progress.version} onSubmit={save} style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'end' }}>
        <label>Completion
          <select name="status" defaultValue={mark?.status || ''} disabled={saving || !environment.writable} style={{ ...control, display: 'block' }}>
            <option value="">Not completed</option>
            <option value="watched">Watched</option>
            <option value="read">Read</option>
          </select>
        </label>
        <label>My rating
          <select name="rating" defaultValue={mark?.rating ?? ''} disabled={saving || !environment.writable} style={{ ...control, display: 'block' }}>
            <option value="">Unrated</option>
            {[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} / 5</option>)}
          </select>
        </label>
        {environment.writable && <button type="submit" disabled={saving} style={{ ...control, background: '#2a4d8f', color: '#fff', border: 0 }}>
          {saving ? 'Saving…' : 'Save progress'}
        </button>}
      </form>
      {mark?.completedAt && <p>Completed on {new Date(mark.completedAt).toLocaleDateString()}</p>}
    </section>
  );
}
