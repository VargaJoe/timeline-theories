import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { CatalogTools } from '../components/CatalogTools';
import { PortableTools } from '../components/PortableTools';
import { PermissionContent } from '../components/PermissionContent';
import { PermissionUnavailable } from '../components/PermissionUnavailable';
import { TimelineEntryEditModal } from '../components/TimelineEntryEditModal';
import { MEDIA_ITEM_CONTENT_TYPE, TIMELINE_ENTRY_CONTENT_TYPE } from '../contentTypes';
import { usePermissionState, usePermissions } from '../hooks/usePermissions';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { readPresentations } from '../services/cardReader';
import { singleChoice } from '../services/contentValues';
import { assertOperations, captureOperationContext, coordinatedReader, reader } from '../services/sensenet';
import { deleteEditorContent, directEditor } from '../services/snEditor';
import type { TimelineHeader } from '../services/timelineDetailReader';
import { TimelineEntryService, type TimelineEntry } from '../services/timelineEntryService';
import type { Timeline } from '../services/timelineService';
import { EditorDetails } from './EditorDetails';
import { EditorExchange } from './EditorExchange';
import { EditorOrder } from './EditorOrder';
import { OccurrenceList, ReaderCover } from './Reader';
import { BackToTimelines } from './TimelineNavigation';
import { orderLabels, resolveOrder, visibleEntries } from './timelineOrder';
import './editor.css';

const EntryPicker = lazy(() => import('./TimelineEntryCreatePage').then(module => ({ default: module.EntryPicker })));
const TraktImport = lazy(() => import('../components/TraktImportDialog').then(module => ({ default: module.TraktImportDialog })));
const BulkUpdate = lazy(() => import('../components/BulkUpdateDialog').then(module => ({ default: module.BulkUpdateDialog })));

type Panel = 'entries' | 'details' | 'add' | 'order' | 'tools';
type Data = { timeline: Timeline; entries: TimelineEntry[] };

export default function TimelineEditorPage() {
  const { id } = useParams();
  const path = timelinesPath + '/' + id;
  const read = usePermissionState(id ? [{ target: path, action: 'read' }] : []);
  const [data, setData] = useState<Data>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reload, setReload] = useState(0);

  function refresh(message = '') {
    setNotice(message);
    setError('');
    setData(undefined);
    setReload(value => value + 1);
  }

  useEffect(() => {
    if (!id || read !== 'allowed') return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const client = directEditor() ? reader : coordinatedReader;
      const { d } = await client.load<TimelineHeader & { revision?: string; image?: Timeline['image'] }>({
        idOrPath: path, requestInit: { signal },
        oDataOptions: {
          metadata: 'no',
          select: ['Id', 'Name', 'Type', 'Path', 'DisplayName', 'Description', 'SortOrder', 'CreationDate', 'IsVisible', 'TimelineType', 'CoverImageUrl'],
        },
      });
      signal.throwIfAborted();
      if (d.Type !== 'Timeline' || d.Path.toLowerCase() !== path.toLowerCase()) throw new Error('Timeline unavailable.');
      const timelineType = singleChoice(d.TimelineType) || 'chronological';
      const [entries, image] = await Promise.all([
        TimelineEntryService.listTimelineEntries(d.Id, d.Path, timelineType === 'publisher-series' ? 'publication-date' : 'position', client),
        directEditor() ? readPresentations([d], 'timeline', signal).then(images => images.get(d.Id)).catch(() => undefined) : d.image,
      ]);
      if (!signal.aborted) setData({ entries, timeline: {
        id: String(d.Id), name: d.Name, displayName: d.DisplayName || d.Name, description: d.Description,
        sort_order: singleChoice(d.SortOrder)?.toLowerCase() === 'release' ? 'release' : 'chronological',
        timelineType, created_at: d.CreationDate, isVisible: d.IsVisible === true,
        coverImageUrl: d.CoverImageUrl, image, revision: d.revision,
      } });
    }
    void load().catch(() => { if (!signal.aborted) setError('Could not load this timeline for editing.'); });
    return () => controller.abort();
  }, [id, path, read, reload]);

  return <div className="tt-catalog tt-reader tt-editor">
    <div className="tt-reading">
      <BackToTimelines />
      {read === 'unavailable' ? <PermissionUnavailable />
        : read === 'denied' ? <p role="status">This timeline is unavailable with your current permissions.</p>
        : error ? <p role="alert">{error} <button className="tt-button" onClick={() => refresh()}>Try again</button></p>
        : !data || read !== 'allowed' ? <p role="status">Loading timeline…</p>
        : <Workspace {...data} refresh={refresh} initialNotice={notice} />}
    </div>
  </div>;
}

function Workspace(props: Data & { refresh: (message?: string) => void; initialNotice: string }) {
  const [timeline, setTimeline] = useState(props.timeline);
  const [entries, setEntries] = useState(props.entries);
  const [panel, setPanel] = useState<Panel>('entries');
  const [notice, setNotice] = useState(props.initialNotice);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [selection, setSelection] = useState<number[]>([]);
  const [editing, setEditing] = useState<TimelineEntry>();
  const [bulk, setBulk] = useState(false);
  const [trakt, setTrakt] = useState(false);
  const [params] = useSearchParams();
  const path = timelinesPath + '/' + timeline.name;
  const timelineId = Number(timeline.id);
  const publisher = timeline.timelineType === 'publisher-series';
  const order = resolveOrder(params.get('order'), publisher);
  const ordered = useMemo(() => visibleEntries(entries, order, publisher, true), [entries, order, publisher]);
  const canAdd = usePermissions([{ target: path, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }]);
  const canEdit = usePermissions([{ target: timeline.id, action: 'update' }]);
  const canReorder = usePermissions(entries.length > 1 ? entries.map(row => ({ target: row.id, action: 'update' })) : []);
  const selected = new Set(selection);
  const mediaTargets = [...new Set(entries.flatMap(row =>
    selected.has(Number(row.id)) && row.mediaItem ? [row.mediaItem.Id] : []))].map(Id => ({ Id }));
  const tools = { timelineId, entries, title: timeline.displayName, refresh: props.refresh };
  const main = panel === 'entries';

  function open(next: Panel, message = '') {
    setError('');
    setNotice(message);
    setSelection([]);
    setPanel(next);
    setTrakt(false);
  }
  function close() { open('entries'); }

  async function remove(entry?: TimelineEntry) {
    const prompt = entry
      ? 'Remove “' + (entry.mediaItem?.DisplayName || entry.displayName) + '” from this timeline? The shared media item will stay in the library.'
      : 'Delete “' + timeline.displayName + '” and all its entries? Shared media stays in the library.';
    if (deleting || !window.confirm(prompt)) return;
    const check = captureOperationContext();
    setDeleting(true);
    setError('');
    try {
      if (directEditor()) {
        await deleteEditorContent(entry
          ? { id: Number(entry.id), type: 'TimelineEntry', path: entry.path }
          : { id: timelineId, type: 'Timeline', path });
      } else if (entry) {
        await TimelineEntryService.deleteTimelineEntry(entry);
      } else {
        const { deleteTimeline } = await import('../services/timelineService');
        await assertOperations([{ target: timeline.id, action: 'delete' }]);
        check();
        await deleteTimeline(timeline.id);
      }
      check();
      if (!entry) { window.location.assign('/timelines'); return; }
      setEntries(rows => rows.filter(row => row.id !== entry.id));
      open('entries', 'Entry removed. The shared media item is unchanged.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not confirm removal. Reload to check the list.');
    } finally { setDeleting(false); }
  }

  return <>
    <header className="tt-intro">
      <ReaderCover timeline={timeline} entries={entries} />
      <div>
        <div className="tt-meta">Editing <span>{entries.length} {entries.length === 1 ? 'entry' : 'entries'}</span></div>
        <h1>{timeline.displayName}</h1>
        <div className="tt-row tt-editor-info">
          <span className="tt-label">{timeline.isVisible ? 'Listed' : 'Unlisted'}</span>
          {panel === 'order' ? orderLabels.manual : orderLabels[order]}
        </div>
      </div>
    </header>
    {main && <div className="tt-view">
      {canAdd && <button className="tt-button tt-primary" title="Add Timeline Entry" disabled={deleting} onClick={() => open('add')}>+ Add entry</button>}
      {canEdit && <button className="tt-button" title="Edit Timeline" disabled={deleting} onClick={() => open('details')}>Timeline details</button>}
      {canReorder && <button className="tt-button" title="Reorder Entries" disabled={deleting} onClick={() => open('order')}>
        {order === 'manual' ? 'Reorder' : 'Edit curated order'}
      </button>}
      <button className="tt-button tt-editor-end" disabled={deleting} onClick={() => open('tools')}>More actions</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    {notice && <p className="tt-notice" role="status">{notice}</p>}
    {((panel === 'details' && !canEdit) || (panel === 'add' && !canAdd) || (panel === 'order' && !canReorder)) &&
      <div className="tt-row">
        <p role="status">This action is unavailable.</p>
        <button className="tt-button" onClick={close}>Back to entries</button>
      </div>}
    {panel === 'details' && canEdit && <EditorDetails timeline={timeline} entries={entries} refresh={tools.refresh}
      onCancel={close} onSaved={updated => { setTimeline(updated); open('entries', 'Timeline saved.'); }}
      onCover={change => setTimeline(current => ({ ...current, ...change }))} />}
    {panel === 'add' && canAdd && <section className="tt-panel tt-stack">
      <h2>Add entry</h2>
      <Suspense fallback={<p role="status">Loading media picker…</p>}>
        <EntryPicker timelineName={timeline.name} initialPosition={entries.reduce((max, row) => Math.max(max, row.position), 0) + 1}
          onCancel={close} onAdded={() => props.refresh('Entry added.')} />
      </Suspense>
    </section>}
    {panel === 'order' && canReorder && <EditorOrder name={timeline.name}
      entries={visibleEntries(entries, 'manual', true, true)} onCancel={close}
      onSaved={rows => {
        if (publisher) props.refresh('Curated order saved.');
        else { setEntries(rows); open('entries', 'Curated order saved.'); }
      }} />}
    {panel === 'tools' && <section className="tt-stack">
      <div className="tt-row"><h2>More actions</h2><button className="tt-button tt-editor-end" onClick={close}>Back to entries</button></div>
      <CatalogTools {...tools} section="copy" />
      <PortableTools timelineId={timelineId} refresh={props.refresh} />
      <EditorExchange timeline={timeline} canImport={canAdd} onImported={props.refresh} />
      {canAdd && <PermissionContent operations={[{ target: mediaLibraryPath, action: 'create', contentType: MEDIA_ITEM_CONTENT_TYPE }]} fallback={null}>
        <details className="tt-panel tt-tool" onToggle={event => setTrakt(event.currentTarget.open)}>
          <summary>Import from Trakt</summary>
          {trakt && <Suspense fallback={<p role="status">Loading Trakt…</p>}>
            <TraktImport timelineName={timeline.name} onImportComplete={() => props.refresh()} />
          </Suspense>}
        </details>
      </PermissionContent>}
      <PermissionContent operations={[{ target: timeline.id, action: 'delete' }]} fallback={null}>
        <div className="tt-panel tt-row">
          <button className="tt-button tt-danger" title="Delete Timeline" disabled={deleting} onClick={() => remove()}>Delete timeline</button>
          <small>Removes the timeline and its entries. Shared media stays in the library.</small>
        </div>
      </PermissionContent>
    </section>}
    {main && !!selection.length && <section className="tt-panel tt-stack tt-selection">
      <div className="tt-row">
        <strong>{selection.length} selected</strong>
        <button className="tt-text" onClick={() => setSelection([])}>Clear selection</button>
        {!!mediaTargets.length && <PermissionContent operations={mediaTargets.map(({ Id }) => ({ target: Id, action: 'update' }))} fallback={null}>
          <button className="tt-button tt-editor-end" title="Bulk Update Media Items" onClick={() => setBulk(true)}>Update shared media</button>
        </PermissionContent>}
      </div>
      <CatalogTools {...tools} section="bulk" selection={selection} />
    </section>}
    {main && !entries.length && <p>No entries in this timeline yet.</p>}
    {main && <OccurrenceList entries={ordered} actions={(entry, index) =>
      <div className="tt-row tt-row-actions">
        <label><input type="checkbox" disabled={deleting} checked={selected.has(Number(entry.id))}
          aria-label={'Select entry ' + (index + 1)}
          onChange={event => {
            setNotice('');
            const id = Number(entry.id);
            setSelection(event.target.checked ? [...selection, id] : selection.filter(value => value !== id));
          }} /> Select</label>
        <PermissionContent operations={[{ target: entry.id, action: 'update' }]} fallback={null}>
          <button className="tt-text" title="Edit Entry" aria-label={'Edit entry ' + (index + 1)} disabled={deleting} onClick={() => setEditing(entry)}>Edit<span className="tt-wide">entry</span></button>
        </PermissionContent>
        <PermissionContent operations={[{ target: entry.id, action: 'delete' }]} fallback={null}>
          <button className="tt-text tt-danger" title="Delete Entry" aria-label={'Remove entry ' + (index + 1) + ' from list'} disabled={deleting} onClick={() => remove(entry)}>Remove<span className="tt-wide">from list</span></button>
        </PermissionContent>
      </div>} />}
    {bulk && <Suspense fallback={<p role="status">Loading media tools…</p>}>
      <BulkUpdate mediaItems={mediaTargets} isOpen onClose={() => setBulk(false)}
        onUpdateComplete={count => { if (count) props.refresh('Shared media updated.'); }} />
    </Suspense>}
    {editing && <TimelineEntryEditModal entry={editing} timelineName={timeline.name} isOpen allowPosition={order === 'manual'}
      onClose={() => setEditing(undefined)} onSave={updated => {
        if (!updated) { props.refresh('Changes saved.'); return; }
        setEntries(current => {
          const next = current.map(row => row.id === updated.id ? updated : row);
          return publisher ? next : next.sort((a, b) => a.position - b.position || Number(a.id) - Number(b.id));
        });
        setNotice('Entry saved.');
      }} />}
  </>;
}
