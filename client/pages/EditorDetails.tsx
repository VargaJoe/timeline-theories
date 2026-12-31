import { lazy, Suspense, useState } from 'react';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import { CatalogTools } from '../components/CatalogTools';
import { timelinesPath } from '../projectPaths';
import { assertOperations, captureOperationContext, patchContentWithRevision } from '../services/sensenet';
import { directEditor, saveTimeline, UnconfirmedWrite } from '../services/snEditor';
import type { Timeline } from '../services/timelineService';
import type { TimelineEntry } from '../services/timelineEntryService';

const ImageEditor = lazy(() => import('../components/ImagePresentationEditor').then(module => ({ default: module.ImagePresentationEditor })));

export function EditorDetails({ timeline, entries, onSaved, onCancel, onCover, refresh }: {
  timeline: Timeline; entries: TimelineEntry[]; onSaved: (updated: Timeline) => void; onCancel: () => void;
  onCover: (change: Partial<Timeline>) => void; refresh: (message: string) => void;
}) {
  const [title, setTitle] = useState(timeline.displayName);
  const [description, setDescription] = useState(timeline.description || '');
  const [visible, setVisible] = useState(!!timeline.isVisible);
  const [sort, setSort] = useState<'chronological' | 'release'>(timeline.sort_order === 'release' ? 'release' : 'chronological');
  const [images, setImages] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [error, setError] = useState('');
  const dirty = title !== timeline.displayName || description !== (timeline.description || '') ||
    visible !== !!timeline.isVisible || sort !== timeline.sort_order;
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (saving || uncertain || !title.trim()) return;
    const check = captureOperationContext();
    setSaving(true);
    setError('');
    try {
      if (directEditor()) {
        const updated = await saveTimeline(timeline, title.trim(), description, sort, visible);
        check();
        onSaved(updated);
      } else {
        if (!timeline.revision) throw new Error('Reload this timeline before editing.');
        await assertOperations([{ target: timeline.id, action: 'update' }]);
        check();
        const updated = await patchContentWithRevision<{ revision: string }>(timelinesPath + '/' + timeline.name, {
          DisplayName: title.trim(), Description: description, SortOrder: sort, IsVisible: visible,
        }, timeline.revision);
        check();
        onSaved({ ...timeline, revision: updated.d.revision, displayName: title.trim(), description, sort_order: sort, isVisible: visible });
      }
    } catch (reason) {
      setUncertain(reason instanceof UnconfirmedWrite);
      setError(reason instanceof Error ? reason.message : 'Failed to update timeline.');
      setSaving(false);
    }
  }

  return <section className="tt-stack" aria-label="Timeline details">
    <form className="tt-panel tt-stack" onSubmit={save}>
      <div className="tt-fields">
        <label className="tt-field">Title
          <input type="text" required value={title} onChange={event => setTitle(event.target.value)} disabled={saving} />
        </label>
        <label className="tt-field">Sort order
          <select value={sort} disabled={saving} onChange={event => setSort(event.target.value === 'release' ? 'release' : 'chronological')}>
            <option value="chronological">Chronological</option>
            <option value="release">Release order</option>
          </select>
        </label>
      </div>
      <div className="tt-field">Description
        <ReactQuill theme="snow" value={description} readOnly={saving}
          onChange={(value, _, source) => { if (source === 'user') setDescription(value); }} />
      </div>
      <label className="tt-row"><input type="checkbox" checked={visible} disabled={saving} onChange={event => setVisible(event.target.checked)} />
        List in the public catalog for visitors who already have read access
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="tt-row">
        <button className="tt-button tt-primary" disabled={saving || uncertain || !title.trim()}>{saving ? 'Saving…' : 'Save'}</button>
        <button className="tt-button" type="button" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
    {dirty ? <small>Save or cancel your changes before editing tags and related timelines.</small> :
      <CatalogTools timelineId={Number(timeline.id)} title={timeline.displayName} entries={entries} section="links" refresh={refresh} />}
    <div className="tt-panel">
      <button className="tt-text" aria-expanded={images} onClick={() => setImages(!images)}>{images ? 'Close images' : 'Edit images'}</button>
      {images && <Suspense fallback={<p role="status">Loading image tools…</p>}>
        <ImageEditor ownerId={Number(timeline.id)} kind="timeline-composite"
          candidates={entries.flatMap(({ mediaItem: media, displayName }) =>
            media && ['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'].includes(media.CoverImageBin?.__mediaresource?.content_type || '')
              ? [{ id: media.Id, title: media.DisplayName || displayName, url: '/api/v1/content/' + media.Id + '/cover', image: media.image }] : [])}
          onSaved={owner => onCover({ image: owner.image as Timeline['image'], revision: owner.revision })} />
      </Suspense>}
    </div>
  </section>;
}
