import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { BOOK_CONTENT_TYPE, MEDIA_ITEM_CONTENT_TYPE } from '../contentTypes';
import { mediaLibraryPath } from '../projectPaths';
import { MediaLibraryService, type MediaItem } from '../services/mediaLibraryService';
import type { MediaCard, MediaDetail } from '../services/mediaReader';
import { assertOperations, captureOperationContext } from '../services/sensenet';
import { deleteEditorContent, directEditor } from '../services/snEditor';
import { uploadMediaCover } from '../services/snCover';
import { invalidatePermissions } from '../services/displayRepository';
import { readMediaForEdit } from '../services/snMediaEditor';
import { PermissionContent } from './PermissionContent';

const MediaItemEditDialog = lazy(() => import('./MediaItemEditDialog').then(module => ({ default: module.MediaItemEditDialog })));
const ImagePresentationEditor = lazy(() => import('./ImagePresentationEditor').then(module => ({ default: module.ImagePresentationEditor })));

export function MediaCreateAccess({ children }: { children: ReactNode }) {
  return <PermissionContent operations={[{ target: mediaLibraryPath, action: 'create', contentType: MEDIA_ITEM_CONTENT_TYPE }]} fallback={null}>
    {children}
  </PermissionContent>;
}

interface CardActions {
  item: MediaCard;
  onSaved: (item: MediaCard) => void;
  onDeleted: () => void;
}

export function MediaCardActions({ item, onSaved, onDeleted }: CardActions) {
  const [editing, setEditing] = useState<MediaItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const openAction = async (action: 'update' | 'delete') => {
    if (busy) return;
    const checkContext = captureOperationContext();
    setBusy(true);
    setError('');
    try {
      const direct = directEditor();
      if (direct && action === 'delete') {
        if (!item.Path || (item.Type !== MEDIA_ITEM_CONTENT_TYPE && item.Type !== BOOK_CONTENT_TYPE)) {
          throw new Error('Reload the media library before deleting this item.');
        }
        if (!window.confirm(`Delete "${item.DisplayName}" from the media library?`)) return;
        checkContext();
        await deleteEditorContent({ id: item.Id, type: item.Type, path: item.Path });
        checkContext();
        if (mounted.current) onDeleted();
        return;
      }
      const current = direct ? await readMediaForEdit(item) : await MediaLibraryService.getMediaItem(item.Id);
      checkContext();
      if (!mounted.current) return;
      if ((!direct && !current.revision) || current.Id !== item.Id || current.Name !== item.Name) {
        throw new Error('This item has changed or its revision is unavailable. Reload the library and try again.');
      }
      if (action === 'update') {
        setEditing(current);
        return;
      }
      if (!window.confirm(`Delete "${current.DisplayName}" from the media library?`)) return;
      await assertOperations([{ target: current.Id, action }]);
      checkContext();
      if (!mounted.current) return;
      await MediaLibraryService.deleteMediaItem(current.Id);
      checkContext();
      if (mounted.current) onDeleted();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Media operation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ position: 'relative', textAlign: 'center' }}>
      <PermissionContent operations={[{ target: item.Id, action: 'update' }]} fallback={null}>
        <button type="button" disabled={busy} onClick={() => void openAction('update')}
          style={{ background: '#28a745', color: '#fff', border: 'none', borderRadius: 4, padding: '6px 12px', margin: '0 4px 8px', cursor: 'pointer' }}>
          Edit
        </button>
        {editing && <Suspense fallback={<p role="status">Loading editor…</p>}>
          <MediaItemEditDialog isOpen mediaItem={editing} onClose={() => setEditing(null)}
            onSave={saved => { if (mounted.current) onSaved(saved); }} />
        </Suspense>}
      </PermissionContent>
      <PermissionContent operations={[{ target: item.Id, action: 'delete' }]} fallback={null}>
        <button type="button" disabled={busy} onClick={() => void openAction('delete')}
          style={{ background: '#dc3545', color: '#fff', border: 'none', borderRadius: 4, padding: '6px 12px', margin: '0 4px 8px', cursor: 'pointer' }}>
          Delete
        </button>
      </PermissionContent>
      {busy && <p role="status">Loading media item…</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function MediaImageTools({ item }: { item: MediaDetail }) {
  const [advanced, setAdvanced] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  async function upload(file: File) {
    setUploading(true);
    setError('');
    try {
      await uploadMediaCover(item, file);
      invalidatePermissions();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Upload failed.');
    } finally { setUploading(false); }
  }
  // The image editor invalidates permissions after each publish, restore or upload.
  // The page refreshes its display projection once through that subscription.
  return (
    <PermissionContent operations={[{ target: item.Id, action: 'update' }]} fallback={null}>
      {directEditor() && <section>
        <PermissionContent operations={[{ target: item.Id, action: 'upload' }]} fallback={null}>
          <label>Upload original <input type="file" accept="image/png,image/jpeg,image/webp" disabled={uploading}
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void upload(file);
            }} /></label>
          <p>Choosing a file saves it immediately. Regenerate published sizes after replacing the original.</p>
          {uploading && <p role="status">Uploading…</p>}
          {error && <p role="alert">{error}</p>}
        </PermissionContent>
        {!advanced && <button type="button" disabled={uploading} onClick={() => setAdvanced(true)}>Manage image sizes</button>}
      </section>}
      {(!directEditor() || advanced) && <Suspense fallback={<p role="status">Loading image tools…</p>}>
        <ImagePresentationEditor ownerId={item.Id} kind="media-sizes" allowOriginalUpload={!directEditor()}
          originalStored={['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'].includes(item.CoverImageBin?.__mediaresource?.content_type || '')}
          candidates={[{ id: item.Id, title: item.DisplayName, url: `/api/v1/content/${item.Id}/cover`, image: item.image }]}
          onSaved={() => undefined} />
      </Suspense>}
    </PermissionContent>
  );
}
