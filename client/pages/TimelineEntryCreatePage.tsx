import { routeSegment } from '../routeSegment.mjs';
import { useState } from 'react';
import { NativeCreationIntent } from '../services/nativeApi';
import { useParams, useNavigate } from 'react-router-dom';
import { MediaLibrarySelector } from '../components/MediaLibrarySelector';
import { getCoverImageUrl } from './timelineDetailDisplay';
import { LazyImage } from '../components/LazyImage';
import { MediaItemCreateForm } from '../components/MediaItemCreateForm';
import { TimelineEntryService } from '../services/timelineEntryService';
import type { MediaItem } from '../services/mediaLibraryService';
import { timelinesPath, mediaLibraryPath } from '../projectPaths';
import { assertOperations, captureOperationContext, type Operation } from '../services/sensenet';
import { usePermissions } from '../hooks/usePermissions';
import { MEDIA_ITEM_CONTENT_TYPE, TIMELINE_ENTRY_CONTENT_TYPE } from '../contentTypes';
import { addEntry, directEditor, UnconfirmedWrite } from '../services/snEditor';
import './editor.css';
import './entryPicker.css';

export default function TimelineEntryCreatePage() {
  const { timelineId: timelineName } = useParams<{ timelineId: string }>();
  const navigate = useNavigate();
  if (!timelineName) return <p role="alert">Timeline unavailable.</p>;
  const returnToTimeline = () => navigate(`/timelines/${routeSegment(timelineName)}`);
  return (
    <div className="tt-catalog tt-editor">
      <section className="tt-panel tt-entry-page">
        <h1>Add Media to Timeline</h1>
        <EntryPicker key={timelineName} timelineName={timelineName} onAdded={returnToTimeline} onCancel={returnToTimeline} />
      </section>
    </div>
  );
}

type MediaSelectionMode = 'select' | 'create';
interface EntryPickerProps {
  timelineName: string;
  initialPosition?: number;
  onAdded: () => void;
  onCancel: () => void;
}

export function EntryPicker({ timelineName, initialPosition = 1, onAdded, onCancel }: EntryPickerProps) {
  const [selectionMode, setSelectionMode] = useState<MediaSelectionMode>('select');
  const [creation] = useState(() => new NativeCreationIntent('entry-'));
  const [selectedMedia, setSelectedMedia] = useState<MediaItem | null>(null);
  const [position, setPosition] = useState(String(initialPosition));
  const [chronologicalDate, setChronologicalDate] = useState('');
  const [chronologicalDescription, setChronologicalDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [entryLabel, setEntryLabel] = useState('mainstory');
  const [importance, setImportance] = useState('essential');
  const [saving, setSaving] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState('');
  const parentPath = timelineName ? `${timelinesPath}/${timelineName}` : '';
  const entryOperations: Operation[] = parentPath ? [{ target: parentPath, action: 'read' }, { target: parentPath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }] : [];
  const canCreateEntry = usePermissions(entryOperations);
  const mediaOperations: Operation[] = [...entryOperations, { target: mediaLibraryPath, action: 'create', contentType: MEDIA_ITEM_CONTENT_TYPE }];
  const canCreateMedia = usePermissions(mediaOperations);

  const handleSelect = (media: MediaItem) => {
    setSelectedMedia(media);
    setSelectionMode('select');
  };

  const handleSave = async () => {
    if (!timelineName || !selectedMedia || !canCreateEntry || saving || unconfirmed) return;
    const checkContext = captureOperationContext();
    setSaving(true);
    setError('');
    try {
      if (directEditor() && selectedMedia.Path) {
        await addEntry(timelineName, selectedMedia, { position: Number(position), chronologicalDate, chronologicalDescription, notes, entryLabel, importance });
      } else {
        await assertOperations([...entryOperations, { target: selectedMedia.Id, action: 'read' }]);
        checkContext();
        await TimelineEntryService.createTimelineEntry({
          displayName: selectedMedia.DisplayName,
          mediaItem: {
            Id: selectedMedia.Id,
            Name: selectedMedia.DisplayName.replace(/\s+/g, '-').toLowerCase(),
            DisplayName: selectedMedia.DisplayName,
            CoverImageUrl: selectedMedia.CoverImageUrl,
          },
          timelineId: 0, // Not used in backend, but required by type
          position: Number(position),
          chronologicalDate: chronologicalDate || undefined,
          chronologicalDescription: chronologicalDescription || undefined,
          notes,
          entryLabel,
          importance,
        }, parentPath, creation);
      }
      checkContext();
      onAdded();
    } catch (error) {
      if (error instanceof UnconfirmedWrite) setUnconfirmed(true);
      setError(error instanceof Error ? error.message : 'Failed to create timeline entry.');
    } finally {
      setSaving(false);
    }
  };

  if (!canCreateEntry) return <p role="status">Adding an entry is unavailable with your current permissions.</p>;

  if (!selectedMedia && selectionMode === 'create') {
    return (
      <div className="tt-entry-picker tt-entry-create">
        <p>Saving creates a shared library item. You can then add it to this timeline.</p>
        <MediaItemCreateForm requiredOperations={entryOperations} onSuccess={handleSelect} onCancel={() => setSelectionMode('select')} />
      </div>
    );
  }

  if (!selectedMedia) {
    return (
      <div className="tt-entry-picker tt-entry-search">
        <div className="tt-row">
          <h3>Choose Media Item</h3>
          <button type="button" className="tt-button tt-primary" disabled={!canCreateMedia} onClick={() => setSelectionMode('create')}>
            Create New Media
          </button>
          <button type="button" className="tt-button" onClick={onCancel}>Cancel</button>
        </div>
        <MediaLibrarySelector onSelect={handleSelect} />
      </div>
    );
  }

  const cover = getCoverImageUrl(selectedMedia);
  const locked = saving || unconfirmed;
  return (
    <form className="tt-entry-picker" onSubmit={event => { event.preventDefault(); void handleSave(); }}>
      <h3>Configure Timeline Entry</h3>
      <div className="tt-row">
        {(selectedMedia.image?.state === 'active' || cover) && (
          <LazyImage src={cover || ''} image={selectedMedia.image} alt={selectedMedia.DisplayName}
            style={{ width: 60, height: 90, objectFit: 'cover', borderRadius: 4 }} />
        )}
        <strong>{selectedMedia.DisplayName}</strong>
        <small>{[selectedMedia.MediaType, selectedMedia.ReleaseDate?.slice(0, 10)].filter(Boolean).join(' · ')}</small>
        <button type="button" className="tt-button" disabled={locked} onClick={() => { setSelectedMedia(null); setError(''); }}>
          Change
        </button>
      </div>
      <div className="tt-fields">
        <label className="tt-field">Position
          <input type="number" min={1} required value={position} onChange={event => setPosition(event.target.value)} />
        </label>
        <label className="tt-field">Entry Label
          <select value={entryLabel} onChange={event => setEntryLabel(event.target.value)}>
            <option value="mainstory">Main story</option>
            <option value="firstappearance">First appearance</option>
            <option value="flashback">Flashback</option>
            <option value="cameo">Cameo</option>
            <option value="reference">Reference</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label className="tt-field">Importance
          <select value={importance} onChange={event => setImportance(event.target.value)}>
            <option value="essential">Essential</option>
            <option value="important">Important</option>
            <option value="optional">Optional</option>
            <option value="skipok">OK to skip</option>
          </select>
        </label>
      </div>
      <div className="tt-fields">
        <label className="tt-field">Chronological Date (UTC)
          <input type="datetime-local" value={chronologicalDate} onChange={event => setChronologicalDate(event.target.value)} />
        </label>
        <label className="tt-field">Chronological Description
          <input type="text" value={chronologicalDescription} maxLength={200} onChange={event => setChronologicalDescription(event.target.value)} />
        </label>
      </div>
      <label className="tt-field">Notes
        <textarea value={notes} onChange={event => setNotes(event.target.value)} rows={3} placeholder="Optional notes about this entry..." />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="tt-row">
        <button type="submit" className="tt-button tt-primary" disabled={locked}>{saving ? 'Adding to Timeline...' : 'Add to Timeline'}</button>
        <button type="button" className="tt-button" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
