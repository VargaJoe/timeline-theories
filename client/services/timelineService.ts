import { repository, captureOperationContext } from './sensenet';
import { timelinesPath } from '../projectPaths';
import { TIMELINE_CONTENT_TYPE } from '../contentTypes';
import { NativeApiError, NativeCreationIntent } from './nativeApi';
import type { ImageDescriptor } from '../utils/imageVariants';

// Timeline service for frontend API calls
export interface Timeline {
  id: string;
  revision?: string;
  name: string;
  displayName: string;
  description?: string;
  sort_order?: string;
  created_at?: string;
  coverImageUrl?: string;
  image?: ImageDescriptor;
  isVisible?: boolean;
  timelineType?: string;
}

export async function createTimeline(data: { name: string; displayName?: string; description?: string; sortOrder?: string; timelineType?: string }, intent = new NativeCreationIntent()): Promise<Timeline> {
  data = structuredClone(data);
  return intent.run({ kind: 'timeline', data }, async () => {
  try {
    // Create a Timeline content under the configured path
    const result = await repository.post({
      requestInit: intent.requestInit(),
      parentPath: timelinesPath,
      contentType: TIMELINE_CONTENT_TYPE,
      oDataOptions: {
        select: ['Id', 'DisplayName', 'Description', 'SortOrder', 'CreationDate', 'IsVisible', 'TimelineType'],
      },
      content: {
        Name: data.name,
        DisplayName: data.displayName || data.name,
        Description: data.description || '',
        SortOrder: data.sortOrder || 'chronological',
        TimelineType: data.timelineType || 'chronological',
      },
    });
    
    return {
      id: String(result.d.Id),
      name: result.d.Name || data.name, // Use the path segment, not DisplayName
      displayName: result.d.DisplayName || data.displayName || data.name,
      description: result.d.Description || data.description,
      sort_order: result.d.SortOrder || data.sortOrder,
      created_at: result.d.CreationDate,
      isVisible: typeof result.d.IsVisible === 'boolean' ? result.d.IsVisible : false,
      timelineType: result.d.TimelineType || data.timelineType || 'chronological',
    };
  } catch (error) {
    console.error('Failed to create timeline:', error);
    if (error instanceof NativeApiError) throw error;
    throw new Error('Failed to create timeline. Please check your connection and try again.');
  }
  }, captureOperationContext());
}

export async function deleteTimeline(idOrPath: string | number, permanent = false): Promise<void> {
  try {
    let resolvedIdOrPath = idOrPath;
    if (typeof idOrPath === 'string' && !idOrPath.startsWith('/') && isNaN(Number(idOrPath))) {
      // Assume it's a timeline name, resolve to full path
      resolvedIdOrPath = `${timelinesPath}/${idOrPath}`;
    }
    await repository.delete({
      idOrPath: resolvedIdOrPath,
      permanent,
    });
  } catch (error) {
    console.error('Failed to delete timeline:', error);
    throw new Error('Failed to delete timeline. Please check your connection and try again.');
  }
}
