import { useState } from 'react';
import { Link } from 'react-router-dom';
import { environment } from '../configuration';
import { routeSegment } from '../routeSegment.mjs';
import { listAdapter } from '../services/listAdapter';
import {
  exportPortable, importPortable, PORTABLE_MAX_BYTES, scanPortableQuality, validatePortable,
  type PortableArchive, type PortableImportResult, type PortableScan,
} from '../domain/portable.mjs';

import './catalog.css';
import './editorTools.css';

const labels: Record<string, string> = {
  Description: 'description', CoverImage: 'cover', MediaType: 'media type',
  ReleaseDate: 'release date or year', ISBN: 'ISBN', Author: 'author',
};

function QualityReport({ report }: { report: PortableScan }) {
  function title(id: number, label: string) {
    const name = report.mediaNames[id];
    return name && name !== '.' && name !== '..'
      ? <Link to={'/media-library/' + routeSegment(name)}>{label} (#{id})</Link>
      : <span>{label} (#{id})</span>;
  }
  return (
    <div className="tt-tool-report" role="region" aria-label="Data quality report" tabIndex={0}>
      <p>Checked this list, {report.mediaCount} distinct works and {report.occurrences} entries.
        Cover checks use saved references without downloading images.</p>
      <details open={report.missing.length > 0}>
        <summary>Missing information ({report.missing.length})</summary>
        <ul>{report.missing.map(row => (
          <li key={row.sourceId}>{title(row.sourceId, row.title)} — {row.fields.map(key => labels[key] ?? key).join(', ')}</li>
        ))}</ul>
      </details>
      <details open={report.duplicates.length > 0}>
        <summary>Possible duplicates ({report.duplicates.length} groups)</summary>
        <p>Review each work separately. Repeated entries for the same work count once.</p>
        {report.duplicates.map(group => (
          <div key={group.reason + group.sourceIds[0]}>
            <strong>{group.reason}</strong>
            <ul>{group.sourceIds.map((id, index) => <li key={id}>{title(id, group.titles[index])}</li>)}</ul>
          </div>
        ))}
      </details>
    </div>
  );
}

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

function QualityTools({ timelineId }: { timelineId: number }) {
  const [report, setReport] = useState<PortableScan>();
  const { busy, run, setStatus, feedback } = useOperation();

  async function scan() {
    setReport(undefined);
    const result = await scanPortableQuality(listAdapter(), timelineId);
    setReport(result);
    setStatus(result.missing.length + ' records with gaps · ' + result.duplicates.length + ' possible duplicate groups');
  }

  return <details className="tt-panel tt-tool">
    <summary>Data quality</summary>
    <p>Find missing details and possible duplicates in the saved timeline.</p>
    <button type="button" className="tt-button" disabled={busy} onClick={() => void run('Checking saved records…', scan)}>Check data quality</button>
    {feedback}
    {report && <QualityReport report={report} />}
  </details>;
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

type Props = { timelineId?: number; section?: 'quality' | 'json' };

export function PortableTools({ timelineId, section }: Props) {
  return <>
    {timelineId && section !== 'json' && <QualityTools key={'quality-' + timelineId} timelineId={timelineId} />}
    {section !== 'quality' && (timelineId || environment.writable) && <JsonTools key={'json-' + timelineId} timelineId={timelineId} />}
  </>;
}

export default PortableTools;
