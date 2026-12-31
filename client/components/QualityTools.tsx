import { lazy, Suspense, useState } from 'react';
import { Link } from 'react-router-dom';
import { routeSegment } from '../routeSegment.mjs';
import { listAdapter } from '../services/listAdapter';
import { captureOperationContext } from '../services/displayRepository';
import type { NativeSnapshot } from '../services/nativeApi';
import { scanMaintenance, type MaintenanceScan } from '../domain/maintenance.mjs';
import { useMaintenance } from './MaintenanceReview';

const MediaPicker = lazy(() => import('./MediaLibrarySelector').then(module => ({ default: module.MediaLibrarySelector })));
const Metadata = lazy(() => import('./BulkUpdateDialog').then(module => ({ default: module.BulkUpdateDialog })));

const labels: Record<string, string> = {
  Description: 'description', CoverImage: 'cover', MediaType: 'media type',
  ReleaseDate: 'release date or year', ISBN: 'ISBN', Author: 'author',
};

export function QualityTools({ timelineId, refresh }: { timelineId: number; refresh: (message: string) => void }) {
  const [report, setReport] = useState<MaintenanceScan & { snapshot: (id: number) => NativeSnapshot | undefined }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [repair, setRepair] = useState<number>();
  const [lookup, setLookup] = useState<number>();
  const { preview, panel, reviewing, locked } = useMaintenance(timelineId, refresh);

  async function scan() {
    if (busy || locked) return;
    setBusy(true);
    setError('');
    setReport(undefined);
    setRepair(undefined);
    try {
      const check = captureOperationContext();
      const site = listAdapter();
      const media = new Map<number, NativeSnapshot>();
      const scan = await scanMaintenance({
        ...site,
        async readMany(ids) {
          const rows = await site.readMany(ids);
          for (const row of rows) media.set(row.Id, row);
          return rows;
        },
        async read(id) {
          // A batch with an inaccessible reference falls back to individual reads.
          const row = await site.read(id);
          if (id !== timelineId) media.set(row.Id, row);
          return row;
        },
      }, timelineId);
      check();
      setReport({ ...scan, snapshot(id) { check(); return media.get(id); } });
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not check this timeline.'); }
    finally { setBusy(false); }
  }
  function title(id: number, label: string) {
    const name = report?.mediaNames[id];
    return name && name !== '.' && name !== '..'
      ? <Link to={'/media-library/' + routeSegment(name)}>{label} (#{id})</Link>
      : <span>{label} (#{id})</span>;
  }

  return <details className="tt-panel tt-tool">
    <summary>Data quality</summary>
    <p>Check for missing metadata, unavailable references and possible duplicates.</p>
    <button className="tt-button" disabled={busy || locked} onClick={() => void scan()}>Check data quality</button>
    {busy && <p role="status">Checking library records…</p>}
    {error && <p role="alert">{error}</p>}
    {panel}
    {report && !reviewing && <div className="tt-quality" role="region" aria-label="Data quality report">
      <p role="status">{report.occurrences} entries · {report.mediaCount} distinct works · {report.broken.length} unavailable references</p>
      {!!report.broken.length && <section>
        <h3>Unavailable references</h3>
        <p>Missing access can also hide a work. Verify the intended replacement before applying a change.</p>
        {report.broken.map(row => <div key={row.entryId} className="tt-proposal">
          <div className="tt-row">
            <strong>{row.position} · {row.title}</strong><span>#{row.entryId} · {row.reason}</span>
            {row.repairable && <button className="tt-button" disabled={locked} onClick={() => setRepair(repair === row.entryId ? undefined : row.entryId)}>
              {repair === row.entryId ? 'Cancel selection' : 'Find replacement'}
            </button>}
          </div>
          {repair === row.entryId && <Suspense fallback={<p role="status">Loading library…</p>}>
            <MediaPicker onSelect={item => { setRepair(undefined); void preview({ kind: 'repair', entryIds: [row.entryId], targetId: item.Id }); }} />
          </Suspense>}
        </div>)}
      </section>}
      <details open={report.duplicates.length > 0}>
        <summary>Possible duplicates ({report.duplicates.length})</summary>
        <p>Keep one reference for this list. Check the edition first. Library items and other lists stay unchanged.</p>
        {report.duplicates.map(group => <DuplicateGroup key={group.reason + group.sourceIds[0]} group={group}
          title={title} locked={locked} onPreview={(sourceId, targetId) => void preview({ kind: 'consolidate', sourceId, targetId })} />)}
      </details>
      <details open={report.missing.length > 0}>
        <summary>Missing information ({report.missing.length})</summary>
        {report.missing.map(row => <div className="tt-row tt-proposal" key={row.sourceId}>
          <div>{title(row.sourceId, row.title)}<p>{row.fields.map(key => labels[key] ?? key).join(', ')}</p></div>
          {row.sourceId !== timelineId && <button className="tt-button tt-editor-end" disabled={locked} onClick={() => setLookup(row.sourceId)}>Find metadata</button>}
        </div>)}
      </details>
    </div>}
    {lookup && <Suspense fallback={<p role="status">Loading metadata tools…</p>}>
      <Metadata isOpen mediaItems={[{ Id: lookup, scanned: report?.snapshot }]} onClose={() => setLookup(undefined)}
        onUpdateComplete={() => refresh('Shared media updated.')} />
    </Suspense>}
  </details>;
}

function DuplicateGroup({ group, title, locked, onPreview }: {
  group: MaintenanceScan['duplicates'][number]; title: (id: number, label: string) => React.ReactNode;
  locked: boolean; onPreview: (source: number, target: number) => void;
}) {
  const [keep, setKeep] = useState<number>();
  return <div className="tt-proposal">
    <strong>{group.reason}</strong>
    <label className="tt-field">Use this record
      <select value={keep ?? ''} disabled={locked} onChange={event => setKeep(Number(event.target.value) || undefined)}>
        <option value="">Select a work</option>
        {group.sourceIds.map((id, i) => <option key={id} value={id}>{group.titles[i]} · #{id}</option>)}
      </select>
    </label>
    {group.sourceIds.map((id, i) => <div className="tt-row" key={id}>
      {title(id, group.titles[i])}
      {keep && keep !== id && <button className="tt-button tt-editor-end" disabled={locked}
        onClick={() => onPreview(id, keep)}>Preview replacing #{id}</button>}
    </div>)}
  </div>;
}
