import { saveMedia } from '../services/snMediaEditor';
import { uploadMediaCover } from '../services/snCover';
import { useState, useEffect, useRef } from 'react';
import { TimelineEntryService } from '../services/timelineEntryService';
import type { TimelineEntry } from '../services/timelineEntryService';
import { MediaLibraryService, type CreateMediaItemRequest } from '../services/mediaLibraryService';
import { assertOperations, captureOperationContext, type Operation } from '../services/sensenet';
import { usePermissions } from '../hooks/usePermissions';
import { directEditor, entryDateInput, saveEntry, UnconfirmedWrite } from '../services/snEditor';

interface TimelineEntryEditModalProps {
  entry: TimelineEntry | null;
  isOpen: boolean;
  allowPosition?: boolean;
  onClose: () => void;
  timelineName: string;
  onSave: (updated?: TimelineEntry) => void | Promise<void>;
}

type EditMode = 'entry' | 'media';

export function TimelineEntryEditModal({ entry, timelineName, isOpen, onClose, onSave, allowPosition = true }: TimelineEntryEditModalProps) {
  const canUpdateEntry = usePermissions(entry ? [{ target: entry.id, action: 'update' }] : []);
  const canUpdateMedia = usePermissions(entry?.mediaItem ? [{ target: entry.mediaItem.Id, action: 'update' }] : []);
  const canUploadMedia = usePermissions(entry?.mediaItem ? [{ target: entry.mediaItem.Id, action: 'upload' }] : []);
  const [editMode, setEditMode] = useState<EditMode>('entry');
  const [loading, setLoading] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [error, setError] = useState('');
  const entryRevision = useRef<string>();
  const mediaRevision = useRef<string>();

  // Entry form state
  const [position, setPosition] = useState(1);
  const [chronologicalDate, setChronologicalDate] = useState('');
  const [chronologicalDescription, setChronologicalDescription] = useState('');
  const [notes, setNotes] = useState('');
  const [entryLabel, setEntryLabel] = useState('mainstory');
  const [importance, setImportance] = useState('essential');

  // Media form state
  const [mediaDisplayName, setMediaDisplayName] = useState('');
  const [mediaType, setMediaType] = useState('');
  const [releaseDate, setReleaseDate] = useState('');
  const [description, setDescription] = useState('');
  const [coverImageUrl, setCoverImageUrl] = useState('');
  const [coverImageMode, setCoverImageMode] = useState<'url' | 'binary'>('url');
  const [coverImageFile, setCoverImageFile] = useState<File | null>(null);
  const mediaMetadataChanged = !!entry?.mediaItem && (
    mediaDisplayName !== (entry.mediaItem.DisplayName || '') ||
    mediaType !== (entry.mediaItem.MediaType || '') ||
    releaseDate !== (entry.mediaItem.ReleaseDate || '') ||
    description !== (entry.mediaItem.Description || '') ||
    (coverImageMode === 'url' && coverImageUrl !== (entry.mediaItem.CoverImageUrl || ''))
  );

  useEffect(() => {
    if (entry && isOpen) {
      entryRevision.current = entry.revision;
      mediaRevision.current = entry.mediaItem?.revision;
      // Initialize entry form
      setPosition(entry.position);
      setChronologicalDate(entryDateInput(entry.chronologicalDate));
      setChronologicalDescription(entry.chronologicalDescription || '');
      setNotes(entry.notes || '');
      setEntryLabel(entry.entryLabel || 'mainstory');
      setImportance(entry.importance || 'essential');

      // Initialize media form
      if (entry.mediaItem) {
        setMediaDisplayName(entry.mediaItem.DisplayName || '');
        setMediaType(entry.mediaItem.MediaType || '');
        setReleaseDate(entry.mediaItem.ReleaseDate || '');
        setDescription(entry.mediaItem.Description || '');
        setCoverImageUrl(entry.mediaItem.CoverImageUrl || '');
        setCoverImageMode('url'); // Default to URL mode
        setCoverImageFile(null);
      }

      setEditMode('entry');
      setError('');
    }
  }, [entry, isOpen]);

  const handleSaveEntry = async () => {
    if (!entry || !canUpdateEntry || loading || unconfirmed) return;
    const checkContext = captureOperationContext();

    setLoading(true);
    setError('');

    try {
      if (directEditor()) {
        const saved = await saveEntry(timelineName, entry, { position, chronologicalDate, chronologicalDescription, notes, entryLabel, importance });
        checkContext();
        await onSave(saved);
        onClose();
        return;
      }
      if (!entryRevision.current) throw new Error('Reload this entry before editing; its content revision is unavailable.');
      await assertOperations([{ target: entry.id, action: 'update' }]);
      checkContext();
      await TimelineEntryService.updateTimelineEntry(entry.id, {
        revision: entryRevision.current,
        position,
        chronologicalDate: chronologicalDate || undefined,
        chronologicalDescription: chronologicalDescription || undefined,
        notes: notes || undefined,
        entryLabel,
        importance,
      });

      await onSave();
      onClose();
    } catch (error) {
      if (error instanceof UnconfirmedWrite) setUnconfirmed(true);
      setError(error instanceof Error ? error.message : 'Failed to update timeline entry');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveMedia = async () => {
    if (!entry?.mediaItem || loading || unconfirmed) return;
    const checkContext = captureOperationContext();

    setLoading(true);
    setError('');

    try {
      const values = {
        DisplayName: mediaDisplayName,
        MediaType: mediaType,
        ReleaseDate: releaseDate,
        Description: description,
        CoverImageUrl: coverImageMode === 'url' ? coverImageUrl : undefined,
      };
      const mediaItemData: Partial<CreateMediaItemRequest> = {};
      for (const field of Object.keys(values) as (keyof typeof values)[]) {
        if (values[field] !== undefined && values[field] !== (entry.mediaItem[field] || '')) {
          mediaItemData[field] = values[field];
        }
      }
      const hasChanges = Object.keys(mediaItemData).length > 0;
      const hasUpload = coverImageMode === 'binary' && coverImageFile !== null;
      if (directEditor()) {
        if (hasChanges) await saveMedia(entry.mediaItem, mediaItemData);
        checkContext();
        if (hasUpload && coverImageFile) await uploadMediaCover(entry.mediaItem, coverImageFile);
        checkContext();
        if (hasChanges || hasUpload) await onSave();
        onClose();
        return;
      }
      if ((hasChanges || hasUpload) && !mediaRevision.current) throw new Error('Reload this media item before editing; its content revision is unavailable.');
      const operations: Operation[] = [];
      if (hasChanges) operations.push({ target: entry.mediaItem.Id, action: 'update' });
      if (hasUpload) operations.push({ target: entry.mediaItem.Id, action: 'upload' });
      await assertOperations(operations);
      if (hasChanges) {
        checkContext();
        const updated = await MediaLibraryService.updateMediaItem(entry.mediaItem.Id, mediaItemData, mediaRevision.current);
        mediaRevision.current = updated.revision;
      }
      if (hasUpload && coverImageFile) {
        checkContext();
        if (!mediaRevision.current) throw new Error('Reload this media item before uploading; its content revision is unavailable.');
        await MediaLibraryService.uploadMediaItemCoverImage(entry.mediaItem.Id, coverImageFile, mediaRevision.current);
      }

      await onSave();
      onClose();
    } catch (error) {
      if (error instanceof UnconfirmedWrite) setUnconfirmed(true);
      setError(error instanceof Error ? error.message : 'Failed to update media item');
    } finally {
      setLoading(false);
    }
  };

  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (!isOpen || !element) return;
    element.showModal();
    return () => element.close();
  }, [isOpen]);

  if (!isOpen || !entry) return null;
  return <dialog className="tt-panel tt-entry-dialog" ref={dialog} aria-labelledby="edit-heading"
    onCancel={event => { event.preventDefault(); if (!loading) onClose(); }}>
    <div><h2 id="edit-heading">Edit Timeline Entry</h2>
      <p>{entry.mediaItem?.DisplayName || entry.displayName}</p>
    </div>
    <div className="tt-row">
      <button className="tt-button" onClick={() => setEditMode('entry')} aria-pressed={editMode === 'entry'}
        disabled={loading || unconfirmed || !canUpdateEntry}>Timeline Entry Data</button>
      <button className="tt-button" onClick={() => setEditMode('media')} aria-pressed={editMode === 'media'}
        disabled={loading || unconfirmed || (!canUpdateMedia && !canUploadMedia)}>Media Item Data</button>
    </div>
    <p>{editMode === 'media' ? 'Changes to this shared item appear in every timeline that uses it.'
      : allowPosition ? 'Changes apply to this occurrence only.' : 'Switch to curated order to change position.'}</p>
    <fieldset className="tt-dialog-fields" disabled={loading || unconfirmed}>
        {/* Entry Form */}
        {editMode === 'entry' && (
          <div className="tt-stack">
            <div className="tt-fields">
              <div className="tt-field">
                <label htmlFor="edit-Position">Position</label>
                <input id="edit-Position"
                  type="number"
                  value={position} disabled={!allowPosition}
                  min={1}
                  onChange={e => setPosition(Number(e.target.value))}
                />
              </div>
              <div className="tt-field">
                <label htmlFor="edit-Entry">Entry Label</label>
                <select id="edit-Entry"
                  value={entryLabel}
                  onChange={e => setEntryLabel(e.target.value)}
                >
                  <option value="mainstory">Main story</option>
                  <option value="firstappearance">First appearance</option>
                  <option value="flashback">Flashback</option>
                  <option value="cameo">Cameo</option>
                  <option value="reference">Reference</option>
                  <option value="other">Other</option>
                </select>
              </div>
            </div>
            <div className="tt-field">
              <label htmlFor="edit-Date">Chronological Date (Optional)</label>
              <input id="edit-Date"
                type="datetime-local"
                value={chronologicalDate}
                onChange={e => setChronologicalDate(e.target.value)}
              />
            </div>
            <div className="tt-field">
              <label htmlFor="edit-TimeNote">Chronological Description (Optional)</label>
              <input id="edit-TimeNote"
                type="text"
                value={chronologicalDescription}
                onChange={e => setChronologicalDescription(e.target.value)}
                maxLength={200}
                placeholder="e.g., 'During the Clone Wars', 'Before Episode IV'"
              />
            </div>
            <div className="tt-field">
              <label htmlFor="edit-Importance">Importance</label>
              <select id="edit-Importance"
                value={importance}
                onChange={e => setImportance(e.target.value)}
              >
                <option value="essential">Essential</option>
                <option value="important">Important</option>
                <option value="optional">Optional</option>
                <option value="skipok">SkipOk</option>
              </select>
            </div>
            <div className="tt-field">
              <label htmlFor="edit-Notes">Notes</label>
              <textarea id="edit-Notes"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                rows={3}
                placeholder="Optional notes about this entry..."
              />
            </div>
          </div>
        )}
        {/* Media Form */}
        {editMode === 'media' && (
          <div className="tt-stack">
            <div className="tt-field">
              <label htmlFor="edit-Display">Display Name</label>
              <input id="edit-Display"
                type="text"
                value={mediaDisplayName}
                disabled={!canUpdateMedia}
                onChange={e => setMediaDisplayName(e.target.value)}
              />
            </div>
            <div className="tt-fields">
              <div className="tt-field">
                <label htmlFor="edit-Media">Media Type</label>
                <select id="edit-Media"
                  value={mediaType}
                  disabled={!canUpdateMedia}
                  onChange={e => setMediaType(e.target.value)}
                >
                  <option value="">Select type...</option>
                  <option value="movie">Movie</option>
                  <option value="tvseries">TV Series</option>
                  <option value="tvseason">TV Season</option>
                  <option value="tvepisode">TV Episode</option>
                  <option value="show">Show</option>
                  <option value="season">Season</option>
                  <option value="episode">Episode</option>
                  <option value="book">Book</option>
                  <option value="comic">Comic</option>
                  <option value="videogame">Video Game</option>
                  <option value="podcast">Podcast</option>
                  <option value="documentary">Documentary</option>
                  <option value="other">Other</option>
                  {mediaType && !['movie','tvseries','tvseason','tvepisode','show','season','episode','book','comic','videogame','podcast','documentary','other'].includes(mediaType) && <option value={mediaType}>{mediaType}</option>}
                </select>
              </div>
              <div className="tt-field">
                <label htmlFor="edit-Release">Release Date</label>
                <input id="edit-Release"
                  type="text"
                  value={releaseDate}
                  disabled={!canUpdateMedia}
                  onChange={e => setReleaseDate(e.target.value)}
                  placeholder="YYYY-MM-DD"
                />
              </div>
            </div>
            <div className="tt-field">
              <span>Cover Image</span>
              <div className="tt-row">
                <label>
                  <input
                    type="radio"
                    name="coverImageMode"
                    checked={coverImageMode === 'url'}
                    disabled={!canUpdateMedia}
                    onChange={() => setCoverImageMode('url')}
                  />
                  External URL
                </label>
                <label>
                  <input
                    type="radio"
                    name="coverImageMode"
                    checked={coverImageMode === 'binary'}
                    disabled={!canUploadMedia}
                    onChange={() => setCoverImageMode('binary')}
                  />
                  Upload Image
                </label>
              </div>
              {coverImageMode === 'url' ? (
                <input
                  type="url" aria-label="Cover image URL"
                  value={coverImageUrl}
                  disabled={!canUpdateMedia}
                  onChange={e => setCoverImageUrl(e.target.value)}
                  placeholder="https://..."
                />
              ) : (
                <input
                  type="file" aria-label="Upload cover image"
                  disabled={!canUploadMedia}
                  accept="image/*"
                  onChange={e => setCoverImageFile(e.target.files?.[0] || null)}
                />
              )}
            </div>
            <div className="tt-field">
              <label htmlFor="edit-Description">Description</label>
              <textarea id="edit-Description"
                value={description}
                disabled={!canUpdateMedia}
                onChange={e => setDescription(e.target.value)}
                rows={4}
                placeholder="Description of the media item..."
              />
            </div>
          </div>
        )}
        {/* Error */}
    </fieldset>
    {error && <p role="alert">{error}</p>}
    <div className="tt-row tt-dialog-footer">
      <button className="tt-button" onClick={onClose} disabled={loading}>Cancel</button>
      <button className="tt-button tt-primary" onClick={editMode === 'entry' ? handleSaveEntry : handleSaveMedia}
        disabled={loading || unconfirmed || (editMode === 'entry' ? !canUpdateEntry : (!canUpdateMedia && mediaMetadataChanged) || (!canUpdateMedia && !canUploadMedia) || (coverImageMode === 'binary' && !!coverImageFile && !canUploadMedia))}>
        {loading ? 'Saving...' : 'Save Changes'}
      </button>
    </div>
  </dialog>;
}
