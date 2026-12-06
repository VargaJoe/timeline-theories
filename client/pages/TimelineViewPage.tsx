import { routeSegment } from '../routeSegment.mjs';
import { lazy, Suspense, useState, useEffect, useRef } from 'react';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import { BulkUpdateDialog } from '../components/BulkUpdateDialog';
import { TraktImportDialog } from '../components/TraktImportDialog';
import { TimelineEntryEditModal } from '../components/TimelineEntryEditModal';
import { PageHeader } from '../components/PageHeader';
import { MEDIA_ITEM_CONTENT_TYPE, TIMELINE_ENTRY_CONTENT_TYPE } from '../contentTypes';
import { DragDropContext, Droppable, Draggable } from 'react-beautiful-dnd';
import { useParams, Link } from 'react-router-dom';
import { LazyImage } from '../components/LazyImage';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { repository, assertOperations, captureOperationContext, patchContentWithRevision, type Operation } from '../services/sensenet';
import { usePermissions, usePermissionState } from '../hooks/usePermissions';
import { PermissionContent } from '../components/PermissionContent';
import { PermissionUnavailable } from '../components/PermissionUnavailable';
import { useSharedAuth } from '../context/useSharedAuth';
import { TimelineEntryService } from '../services/timelineEntryService';
import { loadBackgroundImage } from '../services/sensenet';
import { siteConfig, repositoryUrl } from '../configuration';
import type { Timeline } from '../services/timelineService';
import type { TimelineEntry, MediaItemRef } from '../services/timelineEntryService';

const ImagePresentationEditor = lazy(() => import('../components/ImagePresentationEditor').then(module => ({ default: module.ImagePresentationEditor })));

// Helper function to get cover image URL from MediaItemRef
function getCoverImageUrl(mediaItem: MediaItemRef): string | null {
  // If URL is set, use it
  // Temporary off to avoid use images from other sites
  // if (mediaItem.CoverImageUrl) {
  //   return mediaItem.CoverImageUrl;
  // }
  
  // Otherwise, check if we have a binary image
  if (mediaItem.CoverImageBin?.__mediaresource && mediaItem.CoverImageBin.__mediaresource.content_type !== '') {
    const relativePath = mediaItem.CoverImageBin.__mediaresource.media_src;
    return `${repositoryUrl}${relativePath}`;
  }
  
  return null;
}

function entryReadOperations(entry: TimelineEntry): Operation[] {
  return [{ target: entry.id, action: 'read' }, ...(entry.mediaItem ? [{ target: entry.mediaItem.Id, action: 'read' as const }] : [])];
}

// Type definitions for react-beautiful-dnd to avoid TypeScript any warnings
interface DropResult {
  destination?: {
    index: number;
    droppableId: string;
  } | null;
  source: {
    index: number;
    droppableId: string;
  };
}

interface DraggableProvided {
  innerRef: (element: HTMLElement | null) => void;
  draggableProps: Record<string, unknown>;
  dragHandleProps: Record<string, unknown>;
}

interface DraggableStateSnapshot {
  isDragging: boolean;
}

interface DroppableProvided {
  innerRef: (element: HTMLElement | null) => void;
  droppableProps: Record<string, unknown>;
  placeholder: React.ReactElement;
}

export const TimelineViewPage: React.FC = () => {
  const auth = useSharedAuth();

  // Export handler
  const [isExporting, setIsExporting] = useState(false);
  const handleExportTimeline = async () => {
    if (!auth.isAuthenticated || !timeline) return;
    const checkContext = captureOperationContext();
    const parentPath = `${timelinesPath}/${timeline.name}`;
    
    setIsExporting(true);
    try {
      await assertOperations([{ target: timeline.id, action: 'read' }]);
      const { exportTimelineAsZip } = await import('../services/timelineExportService');
      checkContext();
      const result = await exportTimelineAsZip(
        Number(timeline.id),
        timeline.name,
        parentPath,
        repository
      );
      checkContext();
      
      // Trigger ZIP download
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = result.filename;
      link.click();
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 100);
      
      console.log(`[TimelineViewPage] Export complete. Skipped images: ${result.skippedImagesCount}`);
    } catch (err) {
      console.error('Export error:', err);
    } finally {
      setIsExporting(false);
    }
  };
  
  // Import handler
  const [isImporting, setIsImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const handleImportTimeline = async (file: File) => {
    if (!timeline) return;
    const checkContext = captureOperationContext();
    const parentPath = `${timelinesPath}/${timeline.name}`;
    
    setIsImporting(true);
    try {
      const { prepareTimelineImport } = await import('../services/timelineImportService');
      const plan = await prepareTimelineImport(file, Number(timeline.id), parentPath);
      await assertOperations(plan.operations);
      checkContext();
      const result = await plan.execute();
      
      console.log(`[TimelineViewPage] Import complete. Created: ${result.entriesCreated}, Updated: ${result.entriesUpdated}, Skipped: ${result.entriesSkipped}`);
      
      // Reload entries after import
      setEntriesLoading(true);
      const entries = await TimelineEntryService.listTimelineEntries(Number(timeline.id), parentPath);
      setEntries(entries);
      setEntriesLoading(false);
    } catch (err) {
      console.error('Import error:', err);
      setError(err instanceof Error ? err.message : 'Failed to import timeline.');
    } finally {
      setIsImporting(false);
    }
  };

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      handleImportTimeline(file);
    }
  };

  const DESCRIPTION_ROW_LIMIT = 3;
  const [showFullDescription, setShowFullDescription] = useState(false);
  const { id: timelineName } = useParams<{ id: string }>();
  
  console.log('[TimelineViewPage] Component mounted with timelineName:', timelineName);

  const [timeline, setTimeline] = useState<Timeline | null>(null);
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [backgroundImageUrl, setBackgroundImageUrl] = useState<string | null>(null);
  const [entriesLoading, setEntriesLoading] = useState(false);
  const [entriesError] = useState<string | null>(null);
  const [reorderMode, setReorderMode] = useState(false);
  const [pendingOrder, setPendingOrder] = useState<TimelineEntry[] | null>(null);
  const [showBulkUpdateDialog, setShowBulkUpdateDialog] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editSortOrder, setEditSortOrder] = useState<'chronological' | 'release'>('chronological');
  const [editLoading, setEditLoading] = useState(false);
  const [editError, setEditError] = useState('');
  const [showEntryEditModal, setShowEntryEditModal] = useState(false);
  const [editingEntry, setEditingEntry] = useState<TimelineEntry | null>(null);
  const [loadedContext, setLoadedContext] = useState('');

  const timelinePath = timelineName ? `${timelinesPath}/${timelineName}` : '';
  const readContext = JSON.stringify([timelinePath, auth.accessToken, auth.user?.Id, auth.user?.sub]);
  const readPermission = usePermissionState(timelinePath ? [{ target: timelinePath, action: 'read' }] : []);
  const canRead = readPermission === 'allowed';
  const canCreateEntry = usePermissions(timelinePath ? [{ target: timelinePath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }] : []);
  const reorderOperations: Operation[] = entries.map(entry => ({ target: entry.id, action: 'update' }));
  const canReorder = usePermissions(reorderOperations);
  const mediaUpdateOperations: Operation[] = entries.flatMap(entry => entry.mediaItem ? [{ target: entry.mediaItem.Id, action: 'update' as const }] : []);
  useEffect(() => {
    if (!canReorder) { setReorderMode(false); setPendingOrder(null); }
  }, [canReorder]);

  // Load timeline data
  useEffect(() => {
    console.log('[TimelineViewPage] useEffect triggered, timelineName:', timelineName);
    if (!timelineName || !canRead) {
      console.log('[TimelineViewPage] No timelineName, returning early');
      return;
    }
    
    let cancelled = false;
    const loadTimeline = async () => {
      try {
        setLoading(true);
        setError(null);
        setEntries([]);
        const decodedTimelineName = decodeURIComponent(timelineName);
        console.log(`[TimelineViewPage] Loading timeline: ${timelineName} -> ${decodedTimelineName}`);
        // Load the specific timeline by name (path segment)
        const parentPath = `${timelinesPath}/${decodedTimelineName}`;
        console.log(`[TimelineViewPage] Parent path: ${parentPath}`);
        const result = await repository.load({
          idOrPath: parentPath,
          oDataOptions: {
            select: ['Id', 'Name', 'DisplayName', 'Description', 'SortOrder', 'CreationDate', 'IsVisible', 'TimelineType'],
          },
        });
        if (cancelled) return;
        // Handle SortOrder as array or string, use first element if array, else default to 'chronological'
        let sortOrder: 'chronological' | 'release' = 'chronological';
        let sortOrderRaw: string | undefined = undefined;
        if (Array.isArray(result.d.SortOrder) && result.d.SortOrder.length > 0) {
          sortOrderRaw = result.d.SortOrder[0];
        } else if (typeof result.d.SortOrder === 'string') {
          sortOrderRaw = result.d.SortOrder;
        }
        if (typeof sortOrderRaw === 'string') {
          const val = sortOrderRaw.trim().toLowerCase();
          if (val === 'release' ) sortOrder = 'release';
          else if (val === 'chronological') sortOrder = 'chronological';
        }
        const timelineData = {
          id: String(result.d.Id),
          revision: typeof result.d.revision === 'string' ? result.d.revision : undefined,
          name: decodedTimelineName, // Use the decoded timeline name
          displayName: result.d.DisplayName,
          description: result.d.Description || '',
          sort_order: sortOrder,
          created_at: result.d.CreationDate,
          isVisible: typeof result.d.IsVisible === 'boolean' ? result.d.IsVisible : false,
          timelineType: result.d.TimelineType || 'chronological',
          coverImageUrl: result.d.CoverImageUrl,
          image: result.d.image,
        };
        
        setTimeline(timelineData);
        setEditTitle(result.d.DisplayName);
        setEditDescription(result.d.Description || '');
        setEditSortOrder(sortOrder);
        // Load timeline entries and media items
        setEntriesLoading(true);
        try {
          const entries = await TimelineEntryService.listTimelineEntries(Number(result.d.Id), parentPath, timelineData.timelineType === 'publisher-series' ? 'publication-date' : 'position');
          if (cancelled) return;
          setEntries(entries);
          console.log(`[TimelineViewPage] Successfully loaded ${entries.length} entries`);
        } catch (entriesError) {
          if (cancelled) return;
          console.error('[TimelineViewPage] Error loading entries:', entriesError);
          setError('Failed to load timeline entries: ' + (entriesError instanceof Error ? entriesError.message : String(entriesError)));
        } finally {
          setEntriesLoading(false);
        }
      } catch (err) {
        if (cancelled) return;
        let message = 'Failed to load timeline';
        if (err && typeof err === 'object') {
          if ('message' in err && typeof err.message === 'string') {
            message += ': ' + err.message;
          } else if ('toString' in err && typeof err.toString === 'function') {
            message += ': ' + err.toString();
          }
        }
        console.error('Failed to load timeline:', err);
        setError(message);
        setEntriesLoading(false);
      } finally {
        if (!cancelled) {
          setLoadedContext(readContext);
          setLoading(false);
        }
      }
    };
    loadTimeline();
    return () => { cancelled = true; };
  }, [timelineName, canRead, readContext]);

  // Load background image from SenseNet
  useEffect(() => {
    const loadBackground = async () => {
      try {
        const imageUrl = await loadBackgroundImage(siteConfig.headerBackgroundImagePath);
        if (imageUrl) {
          console.log('[TimelineViewPage] Background image loaded:', imageUrl);
          
          // Test if the image can be loaded by creating an Image object
          const testImage = new Image();
          testImage.onload = () => {
            console.log('[TimelineViewPage] Background image successfully tested');
            setBackgroundImageUrl(imageUrl);
          };
          testImage.onerror = (error) => {
            console.error('[TimelineViewPage] Background image failed to load:', error);
            console.log('[TimelineViewPage] Falling back to gradient background');
            setBackgroundImageUrl(null); // This will trigger gradient fallback in PageHeader
          };
          testImage.src = imageUrl;
        } else {
          console.warn('[TimelineViewPage] No background image URL received, using gradient fallback');
          setBackgroundImageUrl(null); // This will trigger gradient fallback in PageHeader
        }
      } catch (error) {
        console.error('[TimelineViewPage] Error loading background image:', error);
        console.log('[TimelineViewPage] Using gradient fallback due to error');
        setBackgroundImageUrl(null); // This will trigger gradient fallback in PageHeader
      }
    };

    loadBackground();
  }, []);

  const toggleReorderMode = async () => {
    const checkContext = captureOperationContext();
    if (reorderMode && pendingOrder) {
      try {
        await TimelineEntryService.updateEntryPositions(pendingOrder);
        checkContext();
        setEntries(pendingOrder);
        setPendingOrder(null);
      } catch (error) {
        console.error('Error saving display order:', error);
        setError(error instanceof Error ? error.message : 'Failed to save display order.');
        return;
      }
    } else {
      setPendingOrder([...entries]);
    }
    setReorderMode(!reorderMode);
  };

  const onDragEnd = (result: DropResult) => {
    if (!result.destination || !pendingOrder) return;

    const newEntries = Array.from(pendingOrder);
    const [reorderedEntry] = newEntries.splice(result.source.index, 1);
    newEntries.splice(result.destination.index, 0, reorderedEntry);

    setPendingOrder(newEntries);
  };

  if (readPermission === 'checking') return <div role="status" style={{ padding: 24 }}>Checking access…</div>;
  if (readPermission === 'unavailable') return <PermissionUnavailable />;
  if (!canRead) return <div role="status" style={{ padding: 24 }}>This timeline is unavailable with your current permissions.</div>;

  if (loading || loadedContext !== readContext) {
    return (
      <div style={{ padding: 24, textAlign: 'center' }}>
        <div style={{ color: '#666' }}>Loading timeline...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: 24, textAlign: 'center' }}>
        <div style={{ color: '#dc3545', marginBottom: 16 }}>{error}</div>
        <Link 
          to="/timelines" 
          style={{ 
            color: '#007bff', 
            textDecoration: 'none' 
          }}
        >
          ← Back to Timelines
        </Link>
      </div>
    );
  }

  if (!timeline) {
    return (
      <div style={{ padding: 24, textAlign: 'center' }}>
        <div style={{ color: '#666' }}>Timeline not found</div>
        <Link 
          to="/timelines" 
          style={{ 
            color: '#007bff', 
            textDecoration: 'none' 
          }}
        >
          ← Back to Timelines
        </Link>
      </div>
    );
  }

  return (
    <>
      <style>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
      <PageHeader 
        title={timeline.displayName || timeline.name || 'Timeline'}
        subtitle="Timeline Entries"
        backgroundImage={backgroundImageUrl || undefined}
        overlayOpacity={siteConfig.headerOverlayOpacity}
        showSiteTitle={false}
      >
        {/* Header Actions */}
        {canRead && (
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <PermissionContent operations={[{ target: timeline.id, action: 'update' }]} fallback={null}><button
              onClick={() => setEditMode(m => !m)}
              title={editMode ? 'Cancel Edit' : 'Edit Timeline'}
              style={{ 
                background: '#007bff', 
                color: '#fff', 
                border: 'none', 
                borderRadius: 8, 
                padding: '12px', 
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
              }}
            >
              <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
            </button></PermissionContent>
            <PermissionContent operations={[{ target: timeline.id, action: 'delete' }]} fallback={null}><button
              onClick={async () => {
                const checkContext = captureOperationContext();
                if (window.confirm('Are you sure you want to delete this timeline? This action cannot be undone.')) {
                  try {
                    await assertOperations([{ target: timeline.id, action: 'delete' }]);
                    await import('../services/timelineService').then(({ deleteTimeline }) => { checkContext(); return deleteTimeline(timeline.id); });
                    window.location.href = '/timelines';
                  } catch {
                    alert('Failed to delete timeline.');
                  }
                }
              }}
              title="Delete Timeline"
              style={{
                background: '#dc3545',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '12px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
              }}
            >
              <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 6h18M6 6v12a2 2 0 002 2h8a2 2 0 002-2V6" />
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 10v6m6-6v6" />
              </svg>
            </button></PermissionContent>
            <PermissionContent operations={[{ target: timelinePath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }]} fallback={null}><Link
              to={`/timelines/${routeSegment(timelineName)}/add-entry`}
              title="Add Timeline Entry"
              style={{ 
                background: '#28a745', 
                color: '#fff', 
                padding: '12px', 
                borderRadius: 8, 
                textDecoration: 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
              }}
            >
              <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
            </Link></PermissionContent>
            <PermissionContent operations={reorderOperations} fallback={null}><button
              onClick={toggleReorderMode}
              title={reorderMode ? 'Save New Order' : 'Reorder Entries'}
              style={{
                background: reorderMode ? '#dc3545' : '#6c757d',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '12px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
              }}
            >
              <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16V4m0 0L3 8m4-4l4 4m6 0v12m0 0l4-4m-4 4l-4-4" />
              </svg>
            </button></PermissionContent>
            <PermissionContent operations={mediaUpdateOperations} fallback={null}><button
              onClick={() => setShowBulkUpdateDialog(true)}
              title="Bulk Update Media Items"
              style={{
                background: '#fd7e14',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '12px',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)'
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = 'translateY(0)';
                e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
              }}
            >
              <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
            </button></PermissionContent>
            {auth.isAuthenticated && <button
              onClick={handleExportTimeline}
              disabled={isExporting}
              title={isExporting ? "Exporting timeline..." : "Export Timeline (ZIP with TSV + Images)"}
              style={{
                background: isExporting ? '#6c757d' : '#17a2b8',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '12px',
                cursor: isExporting ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)',
                opacity: isExporting ? 0.7 : 1
              }}
              onMouseEnter={e => {
                if (!isExporting) {
                  e.currentTarget.style.transform = 'translateY(-1px)';
                  e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
                }
              }}
              onMouseLeave={e => {
                if (!isExporting) {
                  e.currentTarget.style.transform = 'translateY(0)';
                  e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
                }
              }}
            >
              {isExporting ? (
                <>
                  <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" style={{ animation: 'spin 1s linear infinite' }}>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span style={{ marginLeft: 8 }}>Exporting...</span>
                </>
              ) : (
                <>
                  <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                  </svg>
                  <span style={{ marginLeft: 8 }}>Export Timeline</span>
                </>
              )}
            </button>}
            <PermissionContent operations={[{ target: timelinePath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }]} fallback={null}><label
              title={isImporting ? "Importing timeline..." : "Import Timeline (ZIP with TSV + Images)"}
              style={{
                background: isImporting ? '#6c757d' : '#28a745',
                color: '#fff',
                border: 'none',
                borderRadius: 8,
                padding: '12px',
                cursor: isImporting ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                transition: 'all 0.2s ease',
                boxShadow: '0 2px 4px rgba(0,0,0,0.1)',
                margin: 0,
                opacity: isImporting ? 0.7 : 1,
                pointerEvents: isImporting ? 'none' : 'auto'
              }}
              onMouseEnter={(e) => {
                if (!isImporting) {
                  e.currentTarget.style.transform = 'translateY(-1px)';
                  e.currentTarget.style.boxShadow = '0 4px 8px rgba(0,0,0,0.15)';
                }
              }}
              onMouseLeave={(e) => {
                if (!isImporting) {
                  e.currentTarget.style.transform = 'translateY(0)';
                  e.currentTarget.style.boxShadow = '0 2px 4px rgba(0,0,0,0.1)';
                }
              }}
            >
              {isImporting ? (
                <>
                  <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24" style={{ animation: 'spin 1s linear infinite' }}>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span style={{ marginLeft: 8 }}>Importing...</span>
                </>
              ) : (
                <>
                  <svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
                  </svg>
                  <span style={{ marginLeft: 8 }}>Import Timeline</span>
                </>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".zip"
                style={{ display: 'none' }}
                onChange={handleFileSelect}
                disabled={isImporting}
              />
            </label></PermissionContent>
            {auth.isAuthenticated && <PermissionContent operations={[
              { target: timelinePath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE },
              { target: mediaLibraryPath, action: 'create', contentType: MEDIA_ITEM_CONTENT_TYPE },
            ]} fallback={null}><div title="Import from Trakt List" style={{ display: 'inline-block' }}>
              <TraktImportDialog
                timelineName={timeline.name}
                onImportComplete={() => {
                  setEntriesLoading(true);
                  TimelineEntryService.listTimelineEntries(Number(timeline.id), `${timelinesPath}/${timeline.name}`)
                    .then(setEntries)
                    .finally(() => setEntriesLoading(false));
                }}
              />
            </div></PermissionContent>}
          </div>
        )}

        {/* Edit Form in Header */}
        {editMode && (<PermissionContent operations={[{ target: timeline.id, action: 'update' }]} fallback={null}>
          <form
            onSubmit={async e => {
              e.preventDefault();
              const checkContext = captureOperationContext();
              setEditError('');
              setEditLoading(true);
              try {
                if (!timeline.revision) throw new Error('Reload this timeline before editing; its content revision is unavailable.');
                await assertOperations([{ target: timeline.id, action: 'update' }]);
                checkContext();
                const updated = await patchContentWithRevision<{ revision: string }>(`${timelinesPath}/${timelineName}`, {
                    DisplayName: editTitle,
                    Description: editDescription,
                    SortOrder: editSortOrder,
                }, timeline.revision);
                setTimeline(t => t ? { ...t, revision: updated.d.revision, displayName: editTitle, description: editDescription, sort_order: editSortOrder } : t);
                setEditMode(false);
              } catch (error) {
                setEditError(error instanceof Error ? error.message : 'Failed to update timeline.');
              } finally {
                setEditLoading(false);
              }
            }}
            style={{ marginTop: 24, background: 'rgba(255,255,255,0.95)', padding: 20, borderRadius: 12 }}
          >
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontWeight: 500, color: '#333', display: 'block', marginBottom: 4 }}>Title</label>
              <input
                type="text"
                value={editTitle}
                onChange={e => setEditTitle(e.target.value)}
                required
                style={{
                  width: '100%',
                  padding: 8,
                  border: '1px solid #ddd',
                  borderRadius: 4,
                  boxSizing: 'border-box'
                }}
              />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ fontWeight: 500, color: '#333', display: 'block', marginBottom: 4 }}>Description (HTML supported)</label>
              <ReactQuill
                value={editDescription}
                onChange={setEditDescription}
                theme="snow"
                style={{
                  width: '100%',
                  minHeight: 80,
                  marginBottom: 8,
                  background: '#fff',
                  borderRadius: 4,
                  border: '1px solid #ddd',
                  color: '#222',
                }}
                className="quill-editor-dark"
              />
            </div>
            <div style={{ marginBottom: 16 }}>
              <label style={{ fontWeight: 500, color: '#333', display: 'block', marginBottom: 4 }}>Sort Order</label>
              <select
                value={editSortOrder}
                onChange={e => setEditSortOrder(e.target.value as 'chronological' | 'release')}
                style={{
                  width: '100%',
                  padding: 8,
                  border: '1px solid #ddd',
                  borderRadius: 4,
                  boxSizing: 'border-box'
                }}
              >
                <option value="chronological">Chronological</option>
                <option value="release">Release Order</option>
              </select>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="submit" disabled={editLoading} style={{
                background: '#007bff',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                padding: '8px 16px',
                cursor: editLoading ? 'not-allowed' : 'pointer',
                opacity: editLoading ? 0.6 : 1
              }}>
                {editLoading ? 'Saving...' : 'Save'}
              </button>
              <button type="button" onClick={() => setEditMode(false)} style={{
                background: '#6c757d',
                color: '#fff',
                border: 'none',
                borderRadius: 4,
                padding: '8px 16px',
                cursor: 'pointer'
              }}>
                Cancel
              </button>
            </div>
            {editError && (
              <div style={{ color: '#dc3545', fontSize: 14, marginTop: 8 }}>
                {editError}
              </div>
            )}
          </form>
        </PermissionContent>)}

        {editMode && <PermissionContent operations={[{ target: timeline.id, action: 'update' }]} fallback={null}>
          <Suspense fallback={<p role="status">Loading image tools…</p>}><ImagePresentationEditor ownerId={Number(timeline.id)} kind="timeline-composite" candidates={entries.flatMap(entry => entry.mediaItem && ['image/png', 'image/jpeg', 'image/webp', 'application/octet-stream'].includes(entry.mediaItem.CoverImageBin?.__mediaresource?.content_type || '') ? [{ id: entry.mediaItem.Id, title: entry.mediaItem.DisplayName || entry.displayName, url: `/api/v1/content/${entry.mediaItem.Id}/cover`, image: entry.mediaItem.image }] : [])} onSaved={owner => {
            setTimeline(previous => previous ? { ...previous, revision: owner.revision, image: owner.image as Timeline['image'] } : previous);
          }} /></Suspense>
        </PermissionContent>}
        {/* Timeline Metadata in Header */}
        <div style={{ marginTop: 24, display: 'flex', gap: 24, fontSize: 14, color: 'rgba(255,255,255,0.9)' }}>
          <div>
            <strong>Sort Order:</strong> {timeline.sort_order === 'chronological' ? 'Chronological' : 'Release Order'}
          </div>
          {timeline.created_at && (
            <div>
              <strong>Created:</strong> {new Date(timeline.created_at).toLocaleDateString()}
            </div>
          )}
        </div>
      </PageHeader>

      {/* Main Content */}
      <div className="main-content" style={{ 
        maxWidth: 1200, 
        margin: '0 auto', 
        padding: '0 20px 24px 20px'
      }}>
        {/* Debug Info */}
        <div className='hidden' style={{ background: '#f8f9fa', padding: 12, marginBottom: 16, fontSize: 12, fontFamily: 'monospace' }}>
          <strong>Debug:</strong> timelineName={timelineName}, timeline.name={timeline?.name}, entries.length={entries.length}, entriesLoading={entriesLoading.toString()}, error={error}
        </div>
        {/* Navigation */}
        <div>
          <Link 
            to="/timelines" 
            style={{ 
              color: '#007bff', 
              textDecoration: 'none',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 14
            }}
          >
            <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
            </svg>
            Back to Timelines
          </Link>
        </div>

        {/* Timeline Description */}
        {timeline?.description && !editMode && (
        (() => {
          const tempDiv = document.createElement('div');
          tempDiv.innerHTML = timeline.description;
          tempDiv.style.position = 'absolute';
          tempDiv.style.visibility = 'hidden';
          tempDiv.style.fontSize = '16px';
          tempDiv.style.lineHeight = '1.6';
          tempDiv.style.width = '900px';
          document.body.appendChild(tempDiv);
          const lineHeight = parseFloat(getComputedStyle(tempDiv).lineHeight);
          const totalHeight = tempDiv.offsetHeight;
          const numLines = Math.round(totalHeight / lineHeight);
          document.body.removeChild(tempDiv);
          const isDescriptionLong = numLines > DESCRIPTION_ROW_LIMIT;
          return (
            <div style={{ margin: '0 auto 32px auto', padding: '0' }}>
              <div style={{
                background: 'rgba(255, 255, 255, 0.95)',
                border: '1px solid rgba(0, 0, 0, 0.1)',
                borderRadius: 12,
                padding: 24,
                fontSize: 16,
                lineHeight: 1.6,
                color: '#374151',
                boxShadow: '0 1px 3px rgba(0, 0, 0, 0.1)',
                backdropFilter: 'blur(10px)'
              }}>
                <div style={{
                  fontSize: 14,
                  fontWeight: 600,
                  color: '#6b7280',
                  marginBottom: 8,
                  textTransform: 'uppercase',
                  letterSpacing: '0.5px'
                }}>
                  Description
                </div>
                <div
                  className="timeline-description-content"
                  style={
                    showFullDescription || !isDescriptionLong
                      ? {}
                      : {
                          display: '-webkit-box',
                          WebkitLineClamp: DESCRIPTION_ROW_LIMIT,
                          WebkitBoxOrient: 'vertical',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                        }
                  }
                  dangerouslySetInnerHTML={{ __html: timeline.description }}
                />
                {isDescriptionLong && (
                  <button
                    type="button"
                    onClick={() => setShowFullDescription(v => !v)}
                    style={{
                      marginTop: 12,
                      background: '#e5e7eb',
                      color: '#374151',
                      border: 'none',
                      borderRadius: 6,
                      padding: '6px 16px',
                      cursor: 'pointer',
                      fontSize: 14,
                      fontWeight: 500
                    }}
                  >
                    {showFullDescription ? 'Show less' : 'Show more'}
                  </button>
                )}
              </div>
            </div>
          );
        })()
        )}

        {reorderMode && (
          <div style={{
            background: '#fff3cd',
            border: '1px solid #ffeaa7',
            borderRadius: 8,
            padding: 16,
            marginBottom: 24,
            fontSize: 14
          }}>
            <strong>Reorder Mode:</strong> Drag and drop entries to reorder them, then click "Save New Order" in the header.
          </div>
        )}

        {/* Timeline Entries */}
        {entriesLoading ? (
          <div style={{ textAlign: 'center', padding: 32, color: '#666' }}>
            Loading timeline entries...
          </div>
        ) : entriesError ? (
          <div style={{ textAlign: 'center', padding: 32, color: '#dc3545' }}>
            {entriesError}
          </div>
        ) : entries.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 32, color: '#666' }}>
            <p style={{ marginBottom: 16 }}>No entries in this timeline yet.</p>
            {canCreateEntry && (
              <Link 
                to={`/timelines/${routeSegment(timelineName)}/add-entry`}
                style={{
                  background: '#007bff',
                  color: '#fff',
                  padding: '12px 24px',
                  borderRadius: 8,
                  textDecoration: 'none',
                  display: 'inline-block'
                }}
              >
                Add First Entry
              </Link>
            )}
          </div>
        ) : reorderMode && pendingOrder ? (
          <DragDropContext onDragEnd={onDragEnd}>
            <Droppable droppableId="timeline-entries">
              {(provided: DroppableProvided) => (
                <div
                  ref={provided.innerRef}
                  {...provided.droppableProps}
                  className="timeline-list-grid"
                  style={{ 
                    display: 'grid', 
                    gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))',
                    gap: 16,
                    maxWidth: '1200px',
                    margin: '0 auto',
                    padding: '0'
                  }}
                >
                  {pendingOrder.map((entry, idx) => {
                    return (
                      <PermissionContent key={entry.id} operations={entryReadOperations(entry)} fallback={null}>
                      <Draggable draggableId={entry.id} index={idx}>
                        {(provided: DraggableProvided, snapshot: DraggableStateSnapshot) => (
                          <div
                            ref={provided.innerRef}
                            {...provided.draggableProps}
                            {...provided.dragHandleProps}
                            className="entry-card"
                            style={{
                              background: snapshot.isDragging ? 'rgba(229, 246, 253, 0.95)' : 'rgba(255, 255, 255, 0.95)',
                              borderRadius: 12,
                              border: `2px solid ${snapshot.isDragging ? '#3b82f6' : 'rgba(0, 0, 0, 0.1)'}`,
                              boxShadow: snapshot.isDragging ? '0 8px 24px rgba(59, 130, 246, 0.25)' : '0 1px 3px rgba(0, 0, 0, 0.1)',
                              cursor: 'grab',
                              transition: 'all 0.2s ease',
                              overflow: 'hidden',
                              backdropFilter: 'blur(10px)',
                              position: 'relative',
                              ...(provided.draggableProps.style as React.CSSProperties || {})
                            }}
                          >
                            {/* Drag Handle */}
                            <div style={{
                              position: 'absolute',
                              top: 12,
                              right: 12,
                              background: snapshot.isDragging ? '#3b82f6' : '#9ca3af',
                              color: '#fff',
                              borderRadius: 6,
                              padding: '4px 8px',
                              fontSize: 16,
                              zIndex: 1,
                              cursor: 'grab'
                            }}>
                              ⋮⋮
                            </div>

                            {/* Position Badge */}
                            <div style={{
                              position: 'absolute',
                              top: 12,
                              left: 12,
                              background: 'linear-gradient(135deg, #3b82f6, #1e40af)',
                              color: '#fff',
                              fontSize: 12,
                              fontWeight: 600,
                              padding: '4px 8px',
                              borderRadius: 6,
                              minWidth: 24,
                              textAlign: 'center',
                              zIndex: 1,
                              boxShadow: '0 2px 4px rgba(59, 130, 246, 0.3)'
                            }}>
                              {idx + 1}
                            </div>

                            {/* Cover Image */}
                            <div className="entry-card-image" style={{
                              height: 160,
                              position: 'relative',
                              overflow: 'hidden'
                            }}>
                              {entry.mediaItem && (entry.mediaItem.image && entry.mediaItem.image.state !== 'legacy' || getCoverImageUrl(entry.mediaItem)) ? (
                                <Link
                                  to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
                                  style={{ display: 'block', width: '100%', height: '100%' }}
                                  title={entry.mediaItem.DisplayName}
                                >
                                  <LazyImage
                                    src={getCoverImageUrl(entry.mediaItem) || ''}
                                    image={entry.mediaItem.image}
                                    alt={entry.mediaItem.DisplayName || 'Media cover'}
                                    style={{ 
                                      width: '100%',
                                      height: '100%',
                                      objectFit: 'cover'
                                    }}
                                  />
                                </Link>
                              ) : (
                                <div style={{ 
                                  width: '100%',
                                  height: '100%',
                                  background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  color: '#9ca3af'
                                }}>
                                  <svg width="32" height="32" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                                  </svg>
                                </div>
                              )}
                            </div>

                            {/* Content */}
                            <div className="entry-card-info" style={{ padding: 16 }}>
                              <h4 style={{ 
                                fontSize: 16, 
                                fontWeight: 600, 
                                color: '#1f2937',
                                margin: '0 0 8px 0',
                                lineHeight: '1.4',
                                display: '-webkit-box',
                                WebkitLineClamp: 2,
                                WebkitBoxOrient: 'vertical',
                                overflow: 'hidden'
                              }}>
                                {entry.mediaItem ? (
                                  <Link
                                    to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
                                    style={{ color: '#1f2937', textDecoration: 'none' }}
                                    title={entry.mediaItem.DisplayName}
                                  >
                                    {entry.mediaItem.DisplayName}
                                  </Link>
                                ) : 'Unknown Media'}
                              </h4>
                              {entry.notes && (
                                <p style={{ 
                                  color: '#6b7280', 
                                  margin: 0, 
                                  fontSize: 14,
                                  lineHeight: 1.5,
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical',
                                  overflow: 'hidden'
                                }}>
                                  {entry.notes}
                                </p>
                              )}
                              {(entry.chronologicalDescription || entry.chronologicalDate) && (
                                <div style={{ 
                                  color: '#059669', 
                                  margin: '8px 0 0 0', 
                                  fontSize: 13,
                                  fontWeight: 500,
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: 4
                                }}>
                                  <svg width="14" height="14" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                                  </svg>
                                  {entry.chronologicalDescription || (entry.chronologicalDate ? new Date(entry.chronologicalDate).toLocaleDateString() : '')}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </Draggable>
                      </PermissionContent>
                    );
                  })}
                  {provided.placeholder}
                </div>
              )}
            </Droppable>
          </DragDropContext>
        ) : (
          <div className="timeline-list-grid" style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
            gap: 20,
            maxWidth: '1200px',
            margin: '0 auto',
            padding: 0
          }}>
            {entries.map((entry) => (
              <PermissionContent key={entry.id} operations={entryReadOperations(entry)} fallback={null}>
              <div className="entry-card" style={{ position: 'relative', background: 'transparent', border: 'none', boxShadow: 'none', padding: 0, borderRadius: 16, overflow: 'visible', cursor: 'pointer' }}>
                <div style={{ background: '#fff', borderRadius: 16, boxShadow: '0 2px 8px rgba(42,77,143,0.10)', overflow: 'hidden', display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 320, border: '1px solid #e9ecef', transition: 'box-shadow 0.2s', position: 'relative' }}>
                  {/* Delete Entry Button (admin only) */}
                  <PermissionContent operations={[{ target: entry.id, action: 'update' }]} fallback={null}>
                    <button
                      title="Edit Entry"
                      style={{
                        position: 'absolute',
                        top: 12,
                        right: 52,
                        background: '#28a745',
                        color: '#fff',
                        border: 'none',
                        borderRadius: 8,
                        padding: '6px 10px',
                        cursor: 'pointer',
                        zIndex: 2,
                        boxShadow: '0 2px 4px rgba(0,0,0,0.12)'
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setEditingEntry(entry);
                        setShowEntryEditModal(true);
                      }}
                    >
                      <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                      </svg>
                    </button>
                  </PermissionContent>
                  {/* Delete Entry Button (admin only) */}
                  <PermissionContent operations={[{ target: entry.id, action: 'delete' }]} fallback={null}>
                    <button
                      title="Delete Entry"
                      style={{
                        position: 'absolute',
                        top: 12,
                        right: 12,
                        background: '#dc3545',
                        color: '#fff',
                        border: 'none',
                        borderRadius: 8,
                        padding: '6px 10px',
                        cursor: 'pointer',
                        zIndex: 2,
                        boxShadow: '0 2px 4px rgba(0,0,0,0.12)'
                      }}
                      onClick={async (e) => {
                        e.stopPropagation();
                        const checkContext = captureOperationContext();
                        if (window.confirm('Delete this timeline entry? This cannot be undone.')) {
                          try {
                            await assertOperations([{ target: entry.id, action: 'delete' }]);
                            await import('../services/timelineEntryService').then(({ TimelineEntryService }) => { checkContext(); return TimelineEntryService.deleteTimelineEntry(entry.id); });
                            window.location.reload();
                          } catch {
                            alert('Failed to delete entry.');
                          }
                        }
                      }}
                    >
                      <svg width="16" height="16" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 6h18M6 6v12a2 2 0 002 2h8a2 2 0 002-2V6" />
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 10v6m6-6v6" />
                      </svg>
                    </button>
                  </PermissionContent>
                  {/* Position Badge */}
                  <div style={{
                    position: 'absolute',
                    top: 12,
                    left: 12,
                    background: 'linear-gradient(135deg, #3b82f6, #1e40af)',
                    color: '#fff',
                    fontSize: 12,
                    fontWeight: 600,
                    padding: '4px 8px',
                    borderRadius: 6,
                    minWidth: 24,
                    textAlign: 'center',
                    zIndex: 1,
                    boxShadow: '0 2px 4px rgba(59, 130, 246, 0.3)'
                  }}>
                    {entry.position}
                  </div>
                  {/* Cover image top, portrait aspect ratio */}
                  <div className="entry-card-image" style={{ width: 120, height: 180, position: 'relative', overflow: 'hidden', margin: '24px auto 0 auto', borderRadius: 12, boxShadow: '0 2px 8px rgba(42,77,143,0.10)', background: '#f8f9fa' }}>
                    {entry.mediaItem && (entry.mediaItem.image && entry.mediaItem.image.state !== 'legacy' || getCoverImageUrl(entry.mediaItem)) ? (
                      <Link
                        to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
                        style={{ display: 'block', width: '100%', height: '100%' }}
                        title={entry.mediaItem.DisplayName}
                      >
                        <LazyImage
                          src={getCoverImageUrl(entry.mediaItem) || ''}
                          image={entry.mediaItem.image}
                          alt={entry.mediaItem.DisplayName}
                          style={{
                            width: '100%',
                            height: '100%',
                            objectFit: 'cover',
                            borderRadius: 12,
                            transition: 'transform 0.3s ease'
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.transform = 'scale(1.05)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.transform = 'scale(1)';
                          }}
                        />
                      </Link>
                    ) : (
                      <div style={{
                        width: '100%',
                        height: '100%',
                        background: 'linear-gradient(135deg, #f3f4f6, #e5e7eb)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#9ca3af',
                        borderRadius: 12
                      }}>
                        <svg width="48" height="48" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                        </svg>
                      </div>
                    )}
                  </div>
                  {/* Content below image */}
                  <div className="entry-card-info" style={{ padding: '16px 12px 12px 12px', width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', flex: 1 }}>
                    <h3 style={{
                      marginBottom: 6,
                      color: '#2a4d8f',
                      fontSize: 16,
                      fontWeight: 700,
                      textAlign: 'center',
                      marginTop: 0,
                      wordBreak: 'break-word',
                      lineHeight: 1.2
                    }}>
                      {entry.mediaItem ? (
                        <Link
                          to={`/media-library/${routeSegment(entry.mediaItem.Name)}`}
                          style={{ color: '#2a4d8f', textDecoration: 'none' }}
                          title={entry.mediaItem.DisplayName}
                        >
                          {entry.mediaItem.DisplayName}
                        </Link>
                      ) : 'Unknown Media'}
                    </h3>
                    {entry.notes && (
                      <div style={{ fontSize: 13, color: '#444', marginBottom: 8, textAlign: 'center', maxHeight: 48, overflow: 'hidden', textOverflow: 'ellipsis', lineHeight: 1.3 }}>
                        {entry.notes}
                      </div>
                    )}
                  </div>
                </div>
              </div>
              </PermissionContent>
            ))}
          </div>
        )}
      </div>

      {/* Bulk Update Dialog */}
      {showBulkUpdateDialog && <PermissionContent operations={entries.flatMap(entryReadOperations)} fallback={null}><BulkUpdateDialog
        mediaItems={entries
          .map(entry => entry.mediaItem)
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .map(ref => ({
            Id: ref.Id,
            Name: ref.Name || '',
            DisplayName: ref.DisplayName || ref.Name || '',
            Title: ref.Title,
            Subtitle: ref.Subtitle,
            Description: '',
            MediaType: ref.MediaType || '',
            CoverImageUrl: ref.CoverImageUrl,
            CreationDate: '',
            CreatedBy: { DisplayName: '' }
          }))}
        isOpen={showBulkUpdateDialog}
        onClose={() => setShowBulkUpdateDialog(false)}
        onUpdateComplete={(updatedCount) => {
          // Reload entries after update
          if (updatedCount > 0) {
            setEntriesLoading(true);
            if (timeline) {
              TimelineEntryService.listTimelineEntries(Number(timeline.id), `${timelinesPath}/${timeline.name}`)
                .then(setEntries)
                .finally(() => setEntriesLoading(false));
            }
          }
        }}
      /></PermissionContent>}

      {/* Timeline Entry Edit Modal */}
      {showEntryEditModal && editingEntry && <PermissionContent operations={entryReadOperations(editingEntry)} fallback={null}><TimelineEntryEditModal
        entry={editingEntry}
        isOpen={showEntryEditModal}
        onClose={() => setShowEntryEditModal(false)}
        onSave={async () => {
          const checkContext = captureOperationContext();
          setEntriesLoading(true);
          try {
            if (timeline) {
              const refreshed = await TimelineEntryService.listTimelineEntries(Number(timeline.id), `${timelinesPath}/${timeline.name}`);
              checkContext();
              setEntries(refreshed);
            }
          } finally { setEntriesLoading(false); }
        }}
      /></PermissionContent>}
    </>
  );
};
