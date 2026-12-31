import { useState } from 'react';
import { EXCHANGE_LIMITS } from '../domain/exchange.mjs';
import { timelinesPath } from '../projectPaths';
import { captureOperationContext } from '../services/sensenet';
import type { Timeline } from '../services/timelineService';
import type { prepareTimelineImport } from '../services/timelineImportService';

type Plan = Awaited<ReturnType<typeof prepareTimelineImport>>;

export function EditorExchange({ timeline, canImport, onImported }: {
  timeline: Timeline; canImport: boolean; onImported: (message: string) => void;
}) {
  const [preview, setPreview] = useState<{ file: string; plan: Plan }>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const path = timelinesPath + '/' + timeline.name;

  async function run(task: (check: () => void) => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    setPreview(undefined);
    try {
      await task(captureOperationContext());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Archive operation failed.');
    } finally { setBusy(false); }
  }

  function download() {
    void run(async check => {
      const { exportTimelineAsZip } = await import('../services/timelineExportService');
      check();
      const result = await exportTimelineAsZip(Number(timeline.id), timeline.name, path);
      check();
      const link = document.createElement('a');
      link.href = URL.createObjectURL(result.blob);
      link.download = result.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      setMessage('Export ready. Images skipped: ' + result.skippedImagesCount);
    });
  }

  function inspect(file: File) {
    void run(async check => {
      const { prepareTimelineImport } = await import('../services/timelineImportService');
      check();
      const plan = await prepareTimelineImport(file, Number(timeline.id), path);
      check();
      setPreview({ file: file.name, plan });
    });
  }

  function apply() {
    if (!preview || !canImport) return;
    void run(async check => {
      const result = await preview.plan.execute();
      check();
      onImported('ZIP imported. Created: ' + result.entriesCreated + ' · Updated: ' + result.entriesUpdated +
        ' · Skipped: ' + result.entriesSkipped + '. ' + result.errors.join(' '));
    });
  }

  return <details className="tt-panel tt-tool">
    <summary>ZIP import and export</summary>
    <p>ZIP contains a TSV file and images. Import writes to <strong>{timeline.displayName}</strong> and can replace shared media covers.</p>
    <div className="tt-row">
      <button className="tt-button" title="Export Timeline (ZIP with TSV + Images)" disabled={busy || !!preview} onClick={download}>Export Timeline</button>
      {canImport && <label className="tt-field">Preview ZIP
        <input type="file" accept=".zip" disabled={busy} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) inspect(file);
        }} />
      </label>}
    </div>
    {canImport && <small>Up to {EXCHANGE_LIMITS.archiveBytes / 1024 / 1024} MiB and {EXCHANGE_LIMITS.rows} rows. Media must exist in this library.</small>}
    {preview && canImport && <div>
      <p><strong>{preview.file}</strong> → {timeline.displayName}</p>
      <p>New entries: {preview.plan.operations.filter(op => op.action === 'create').length} ·
        Updates: {preview.plan.operations.filter(op => op.action === 'update').length} ·
        Shared covers: {preview.plan.operations.filter(op => op.action === 'upload').length}</p>
      <div className="tt-row">
        <button className="tt-button tt-primary" disabled={busy} onClick={apply}>Import into this timeline</button>
        <button className="tt-button" onClick={() => setPreview(undefined)}>Cancel</button>
      </div>
    </div>}
    {(busy || message) && <p role="status">{busy ? 'Working…' : message}</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
