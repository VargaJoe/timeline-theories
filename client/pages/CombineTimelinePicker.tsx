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
    <details className="tt-combine">
      <summary className="tt-button">Combine with another timeline</summary>
      <p>Choose a second timeline to read both in story order. Each original stays unchanged.</p>
      <form
        onSubmit={event => { event.preventDefault(); void search(0); }}>
        <input aria-label="Second timeline title" type="search" value={query} placeholder="Title or part of a title"
          onChange={event => { reset(); setQuery(event.target.value); }} />
        <button type="submit" disabled={status === 'loading'} className="tt-button tt-primary">
          Find timelines
        </button>
      </form>
      {choices.map(row => (
        <Link key={row.id} state={state} to={{ search: new URLSearchParams({ with: row.name, order: 'story' }).toString() }}
          className="tt-choice">
          {row.displayName} <small>({row.name})</small>
        </Link>
      ))}
      {status === 'loading' && <p role="status">Finding timelines…</p>}
      {status === 'error' && <p role="alert">Could not load timelines. Try again.</p>}
      {status === 'done' && !choices.length && !more && <p role="status">No other timelines found.</p>}
      {more && <button type="button" disabled={status === 'loading'} className="tt-button"
        onClick={() => void search(rows.length)}>Show more timelines</button>}
    </details>
  );
}
