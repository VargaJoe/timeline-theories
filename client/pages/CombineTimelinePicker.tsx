import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useSharedAuth } from '../context/useSharedAuth';
import { getTimelines } from '../services/timelineReader';
import type { Timeline } from '../services/timelineService';

const pageSize = 10;

export function CombineTimelinePicker({ timeline }: { timeline: Timeline }) {
  const { state } = useLocation();
  const { user } = useSharedAuth();
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<Timeline[]>([]);
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const [more, setMore] = useState(false);
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), []);

  function reset() {
    request.current?.abort();
    setRows([]);
    setMore(false);
    setStatus('idle');
  }
  async function search(skip: number) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus('loading');
    try {
      const page = await getTimelines(!!user, '', skip, pageSize, 'alphabetical', controller.signal, query.trim());
      if (controller.signal.aborted) return;
      setRows(previous => skip ? previous.concat(page) : page);
      setMore(page.length === pageSize);
      setStatus('done');
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    }
  }

  const choices = rows.filter(row => row.id !== timeline.id);
  return (
    <details style={{ marginBottom: 24, border: '1px solid #cad6e4', background: 'white', borderRadius: 10, padding: '0 16px' }}>
      <summary style={{ cursor: 'pointer', padding: '14px 0', color: '#234d85', fontWeight: 600 }}>Combine with another timeline</summary>
      <p style={{ marginTop: 0 }}>Choose a second timeline to read both in story order. Each original stays unchanged.</p>
      <form style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingBottom: 12 }}
        onSubmit={event => { event.preventDefault(); void search(0); }}>
        <input aria-label="Second timeline title" type="search" value={query} placeholder="Title or part of a title"
          style={{ flex: '1 1 200px', minWidth: 0, border: '1px solid #90a5bc', borderRadius: 8, padding: '8px 12px', font: 'inherit' }}
          onChange={event => { reset(); setQuery(event.target.value); }} />
        <button type="submit" disabled={status === 'loading'} style={{ minHeight: 44, padding: '8px 16px',
          borderRadius: 8, border: 0, color: 'white', background: '#2a4d8f', font: 'inherit', cursor: 'pointer' }}>
          Find timelines
        </button>
      </form>
      {choices.map(row => (
        <Link key={row.id} state={state} to={{ search: new URLSearchParams({ with: row.name, order: 'story' }).toString() }}
          style={{ display: 'block', padding: '12px 0', color: '#234d85', overflowWrap: 'anywhere', borderTop: '1px solid #e4ebf3' }}>
          {row.displayName} <small>({row.name})</small>
        </Link>
      ))}
      {status === 'loading' && <p role="status">Finding timelines…</p>}
      {status === 'error' && <p role="alert">Could not load timelines. Try again.</p>}
      {status === 'done' && !choices.length && !more && <p role="status">No other timelines found.</p>}
      {more && <button type="button" disabled={status === 'loading'} style={{ minHeight: 44, marginBottom: 12 }}
        onClick={() => void search(rows.length)}>Show more timelines</button>}
    </details>
  );
}
