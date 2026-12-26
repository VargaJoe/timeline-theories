import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { MEDIA_ITEM_CONTENT_TYPE } from '../contentTypes';
import { mediaLibraryPath } from '../projectPaths';
import { MediaLibraryService, type MediaItem } from '../services/mediaLibraryService';
import type { MediaCard, MediaDetail } from '../services/mediaReader';
import { assertOperations, captureOperationContext } from '../services/sensenet';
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
      // Cards contain display fields only. Resolve the current revision before
      // offering the form or asking for confirmation on a named item.
      const current = await MediaLibraryService.getMediaItem(item.Id);
      checkContext();
      if (!mounted.current) return;
      if (!current.revision || current.Id !== item.Id || current.Name !== item.Name) {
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
  // The image editor invalidates permissions after each publish, restore or upload.
  // The page refreshes its display projection once through that subscription.
  return (
    <PermissionContent operations={[{ target: item.Id, action: 'update' }]} fallback={null}>
      <Suspense fallback={<p role="status">Loading image tools…</p>}>
        <ImagePresentationEditor ownerId={item.Id} kind="media-sizes"
          originalStored={['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'].includes(item.CoverImageBin?.__mediaresource?.content_type || '')}
          candidates={[{ id: item.Id, title: item.DisplayName, url: `/api/v1/content/${item.Id}/cover`, image: item.image }]}
          onSaved={() => undefined} />
      </Suspense>
    </PermissionContent>
  );
}
