import { useState } from 'react';
import { applyMaintenance, previewMaintenance, type MaintenancePreview, type MaintenanceRequest } from '../domain/maintenance.mjs';
import { listAdapter } from '../services/listAdapter';
import { usePermissions } from '../hooks/usePermissions';

export function useMaintenance(timelineId: number, refresh: (message: string) => void) {
  const [review, setReview] = useState<{ adapter: ReturnType<typeof listAdapter>; plan: MaintenancePreview }>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const canApply = usePermissions(review?.plan.changes.map(row => ({ target: row.entryId, action: 'update' })) ?? []);

  async function preview(request: MaintenanceRequest) {
    if (busy) return;
    setBusy('Preparing preview…');
    setError('');
    try {
      const adapter = listAdapter();
      const plan = await previewMaintenance(adapter, timelineId, request);
      setReview({ adapter, plan });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to prepare changes.');
    } finally { setBusy(''); }
  }

  async function apply() {
    if (!review || busy || !canApply) return;
    setBusy('Saving entries…');
    setError('');
    try {
      const ids = await applyMaintenance(review.adapter, review.plan);
      refresh('Updated ' + ids.length + (ids.length === 1 ? ' entry.' : ' entries.'));
    } catch (reason) {
      setReview(undefined);
      setError(reason instanceof Error ? reason.message : 'Check saved entries before retrying.');
    } finally { setBusy(''); }
  }

  const plan = review?.plan;
  const panel = <>
    {busy && <p role="status">{busy}</p>}
    {error && <p role="alert">{error}</p>}
    {plan && <section className="tt-review" aria-label="Review entry changes">
      <strong>{plan.changes.length ? 'Review entry changes' : 'The selected entries already match.'}</strong>
      {plan.targetTitle && <p>Use <strong>{plan.targetTitle}</strong> on this timeline only. All occurrences and both library records stay in place.</p>}
      <ol className="tt-changes">{plan.changes.map(row => <li key={row.entryId}>
        <strong>{row.position} · {row.title}</strong> <small>#{row.entryId}</small>
        {Object.keys(row.after).map(key => <div key={key}>{key} · {String(row.before[key] ?? '—') || '—'} → {String(row.after[key])}</div>)}
      </li>)}</ol>
      <div className="tt-row">
        <button className="tt-button" disabled={!!busy} onClick={() => setReview(undefined)}>Cancel preview</button>
        {!!plan.changes.length && <button className="tt-button tt-primary" disabled={!!busy || !canApply}
          onClick={() => void apply()}>Apply changes ({plan.changes.length})</button>}
      </div>
    </section>}
  </>;
  return { preview, panel, reviewing: !!review, locked: !!busy || !!review };
}
