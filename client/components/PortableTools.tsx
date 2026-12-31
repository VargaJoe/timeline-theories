import { useState } from 'react';
import { Link } from 'react-router-dom';
import { QualityTools } from './QualityTools';
import { environment } from '../configuration';
import { routeSegment } from '../routeSegment.mjs';
import { listAdapter } from '../services/listAdapter';
import {
  exportPortable, importPortable, PORTABLE_MAX_BYTES, validatePortable,
  type PortableArchive, type PortableImportResult,
} from '../domain/portable.mjs';

import './catalog.css';
import './editorTools.css';

function counts(media: number, entries: number, covers: number) {
  return media + ' works · ' + entries + ' entries · ' + covers + ' covers';
}

function summary(archive: PortableArchive) {
  return counts(archive.media.length, archive.entries.length, [archive.timeline, ...archive.media].filter(row => row.cover).length);
}

function useOperation() {
  const [busy, setBusy] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function run(label: string, operation: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setError('');
    setStatus('');
    try {
      await operation();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not complete the operation.');
    } finally {
      setBusy('');
    }
  }

  return {
    busy: !!busy, run, setStatus, setError,
    feedback: <>
      <div role="status">{busy || status}</div>
      {error && <div role="alert">{error}</div>}
    </>,
  };
}

function JsonTools({ timelineId }: { timelineId?: number }) {
  const [preview, setPreview] = useState<PortableArchive>();
  const [created, setCreated] = useState<PortableImportResult>();
  const { busy, run, setStatus, setError, feedback } = useOperation();

  async function download() {
    if (!timelineId) return;
    const archive = await exportPortable(listAdapter(), timelineId);
    const url = URL.createObjectURL(new Blob([JSON.stringify(archive)], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.download = 'timeline-' + timelineId + '.json';
    anchor.href = url;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    setStatus('Download prepared · ' + summary(archive));
  }

  async function inspect(file: File) {
    setCreated(undefined);
    setPreview(undefined);
    if (file.size > PORTABLE_MAX_BYTES) throw new Error('Choose a portable JSON file up to 64 MiB.');
    let value: unknown;
    try { value = JSON.parse(await file.text()); } catch { throw new Error('Could not read the selected JSON file.'); }
    setPreview(validatePortable(value));
  }

  async function restore() {
    if (!preview || !environment.writable) return;
    const adapter = listAdapter();
    let started = false;
    try {
      const result = await importPortable({
        ...adapter,
        commit: commands => {
          started = true;
          return adapter.commit(commands);
        },
      }, preview);
      setCreated(result);
      setPreview(undefined);
      setStatus('Created a new timeline · ' + counts(result.mediaIds.length, result.entryIds.length, result.covers));
    } catch (reason) {
      if (!started) throw reason;
      setPreview(undefined);
      const detail = reason instanceof Error ? reason.message : '';
      throw new Error('Import stopped. Some records may already be saved. Check the timeline list and media library before trying again to avoid duplicates. ' + detail);
    }
  }

  return (
    <details className="tt-panel tt-tool">
      <summary>{timelineId ? 'Portable JSON' : 'Restore a portable timeline'}</summary>
      {timelineId && <>
        <p>Download the saved timeline with its readable entries, media and covers.
          Links to other lists and custom image layouts cannot be transferred.</p>
        <button type="button" className="tt-button" disabled={busy} onClick={() => void run('Preparing portable copy…', download)}>Download portable JSON</button>
      </>}
      {environment.writable && (
        <div className="tt-tool-restore">
          <label className="tt-field">Restore a portable JSON file (up to 64 MiB)
            <input type="file" accept=".json,application/json" disabled={busy}
              onChange={event => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void run('Validating archive…', () => inspect(file));
              }} />
          </label>
          {preview && (
            <div aria-live="polite">
              <strong>{preview.timeline.fields.DisplayName}</strong> · {summary(preview)}
              <p>This creates a separate timeline and new media records. The timeline starts hidden in the catalog.
                Repository permissions control direct access. An interrupted import can leave partial records.</p>
              <button type="button" className="tt-button tt-primary" disabled={busy}
                onClick={() => void run('Creating a new copy…', restore)}>Create a new copy</button>{' '}
              <button type="button" className="tt-button" disabled={busy} onClick={() => { setPreview(undefined); setError(''); }}>Cancel</button>
            </div>
          )}
        </div>
      )}
      {feedback}
      {created && <Link to={'/timelines/' + routeSegment(created.timelineName)}>Open the new timeline</Link>}
    </details>
  );
}

type Props = { timelineId?: number; refresh?: (message: string) => void; section?: 'quality' | 'json' };

export function PortableTools({ timelineId, section, refresh }: Props) {
  return <>
    {timelineId && refresh && section !== 'json' && <QualityTools refresh={refresh} key={'quality-' + timelineId} timelineId={timelineId} />}
    {section !== 'quality' && (timelineId || environment.writable) && <JsonTools key={'json-' + timelineId} timelineId={timelineId} />}
  </>;
}

export default PortableTools;
