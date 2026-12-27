import { repository, reader, assertOperations, captureOperationContext, patchContentWithRevision } from './sensenet';
import { mediaLibraryPath } from '../projectPaths';
import { TIMELINE_ENTRY_CONTENT_TYPE } from '../contentTypes';
import { lastContentPage, readEntryDate, singleChoice } from './contentValues';
import { acknowledgeNativeCommands, applyNativeCommands, cachedNativeSnapshot, nativeSnapshots, NativeCreationIntent } from './nativeApi';
import type { ImageDescriptor } from '../utils/imageVariants';

// Minimal MediaItem reference type for expanded reference
export interface MediaItemRef {
  Type?: string;
  Path?: string;
  image?: ImageDescriptor;
  Name: string;
  Id: number;
  revision?: string;
  DisplayName?: string;
  Title?: string;
  Subtitle?: string;
  MediaType?: string;
  CoverImageUrl?: string;
  ReleaseDate?: string;
  Description?: string;
  Author?: string;
  Publisher?: string;
  ISBN?: string;
  PublicationYear?: number;
  Genre?: string | string[];
  Tags?: string | string[];
  CoverImageBin?: {
    __mediaresource?: {
      media_src: string;
      content_type?: string;
    };
  };
}

export interface TimelineEntry {
  id: string;
  path?: string;
  revision?: string;
  name?: string;
  displayName: string;
  mediaItem: MediaItemRef | null;
  timelineId: number;
  position: number;
  chronologicalDate?: string;
  chronologicalDescription?: string;
  releaseOrderPosition?: number;
  notes?: string;
  entryLabel?: string;
  isOptional?: boolean;
  arcGroup?: string;
  importance?: string;
  createdBy?: string;
}

// Service methods for TimelineEntry CRUD
export class TimelineEntryService {
  static async deleteTimelineEntry(entry: TimelineEntry): Promise<void> {
    const check = captureOperationContext();
    const id = Number(entry.id);
    await assertOperations([{ target: entry.id, action: 'delete' }]);
    check();
    // Confirm the current parent before a coordinated delete.
    const [current] = await nativeSnapshots([id]);
    check();
    if (current.Type !== TIMELINE_ENTRY_CONTENT_TYPE || current.Id !== id ||
        current.Path !== entry.path || current.ParentId !== entry.timelineId ||
        (entry.revision && entry.revision !== current.revision)) {
      throw new Error('This entry changed. Reload the timeline before deleting it.');
    }
    const commands = [{ action: 'delete', targetId: id, expectedRevision: current.revision }];
    await applyNativeCommands(commands, check);
    check();
    acknowledgeNativeCommands(commands);
  }

  // List all entries for a given timeline
  static async listTimelineEntries(timelineId: number, parentPath: string, sortBy: 'position' | 'publication-date' | 'chronological-date',
    client: Pick<typeof reader, 'loadCollection'>, exportFields = false): Promise<TimelineEntry[]> {
    const results: Record<string, unknown>[] = [];
    const checkContext = captureOperationContext();
    for (;;) {
      checkContext();
      const result = await client.loadCollection<{ Id: number; Name: string; Path: string; Type: string } & Record<string, unknown>>({
        path: parentPath,
        oDataOptions: {
          metadata: 'no',
          query: `+TypeIs:TimelineEntry +Hidden:0`,
          select: [
            'Id',
            'Type',
            'Path',
            'Name',
            'DisplayName',
            ...(exportFields ? ['MediaItem/Author', 'MediaItem/Publisher', 'MediaItem/ISBN', 'MediaItem/PublicationYear', 'MediaItem/Genre', 'MediaItem/Tags'] : []),
            'MediaItem/Id',
            'MediaItem/Type',
            'MediaItem/Path',
            'MediaItem/Description',
            'MediaItem/ReleaseDate',
            'MediaItem/Name',
            'MediaItem/DisplayName',
            'MediaItem/Title',
            'MediaItem/Subtitle',
            'MediaItem/MediaType',
            'MediaItem/CoverImageUrl',
            'MediaItem/CoverImageBin',
            'Position',
            'ChronologicalDate',
            'ChronologicalDescription',
            'ReleaseOrderPosition',
            'Notes',
            'EntryLabel',
            'IsOptional',
            'ArcGroup',
            'Importance',
            'CreatedBy',
          ],
          expand: ['MediaItem'], // Expand the MediaItem reference
          orderby: sortBy === 'publication-date' ? ['MediaItem/PublicationYear','Id'] : sortBy === 'chronological-date' ? ['ChronologicalDate','Id'] : ['Position','Id'],
          top: 100, skip: results.length,
        },
      });
      results.push(...result.d.results);
      if (lastContentPage(result.d, results.length, 100)) break;
    }
    checkContext();
    return results.map((item: Record<string, unknown>) => {
      if (exportFields && (item.Type !== TIMELINE_ENTRY_CONTENT_TYPE || (Array.isArray(item.MediaItem) && item.MediaItem.length > 1))) {
        throw new Error('Invalid entry or ambiguous media reference in export.');
      }
      const media = (Array.isArray(item.MediaItem) ? item.MediaItem[0] : item.MediaItem) as (Omit<MediaItemRef, 'MediaType'> & { MediaType?: string | string[] }) | undefined;
      return {        id: String(item.Id),
        path: item.Type === TIMELINE_ENTRY_CONTENT_TYPE ? item.Path as string : undefined,
        revision: typeof item.revision === 'string' ? item.revision : undefined,
        name: item.Name as string,
        displayName: item.DisplayName as string,
        mediaItem: media ? { ...media, ReleaseDate: readEntryDate(media.ReleaseDate), MediaType: singleChoice(media.MediaType) } : null,
        timelineId,
        position: Number(item.Position),
        chronologicalDate: readEntryDate(item.ChronologicalDate),
        chronologicalDescription: item.ChronologicalDescription as string | undefined,
        releaseOrderPosition: item.ReleaseOrderPosition as number | undefined,
        notes: item.Notes as string | undefined,
        entryLabel: singleChoice(item.EntryLabel as string | string[] | undefined),
        isOptional: item.IsOptional as boolean | undefined,
        arcGroup: item.ArcGroup as string | undefined,
        importance: singleChoice(item.Importance as string | string[] | undefined),
        createdBy: item.CreatedBy as string | undefined,
      };
    });
  }

  /**
   * Create a TimelineEntry under the given timeline path
   * @param data TimelineEntry data (excluding id)
   * @param parentPath Path of the parent timeline (required)
   */
  static async createTimelineEntry(data: Omit<TimelineEntry, 'id'>, parentPath: string, intent = new NativeCreationIntent('entry-')): Promise<TimelineEntry & { mediaItemPath?: string }> {
    data = structuredClone(data);
    const checkContext = captureOperationContext();
    return intent.run({ kind: 'entry', parentPath, data }, async name => {
    await assertOperations([{ target: parentPath, action: 'create', contentType: TIMELINE_ENTRY_CONTENT_TYPE }]);
    if (!data.mediaItem?.Id) throw new Error('An entry needs a local media reference');
    const media = await reader.load({ idOrPath: data.mediaItem.Id, oDataOptions: { select: ['Path'] } });
    if (!media.d.Path?.startsWith(mediaLibraryPath + '/')) throw new Error('Media reference is outside the project library');
    checkContext();
    const result = await repository.post({
      requestInit: intent.requestInit(),
      parentPath,
      contentType: TIMELINE_ENTRY_CONTENT_TYPE,
      content: {
        Name: data.name || name,
        DisplayName: data.displayName || data.mediaItem?.DisplayName || 'Unnamed Entry',
        MediaItem: data.mediaItem?.Id, // Reference field (id)
        Position: data.position,
        ChronologicalDate: data.chronologicalDate,
        ChronologicalDescription: data.chronologicalDescription,
        ReleaseOrderPosition: data.releaseOrderPosition,
        Notes: data.notes,
        EntryLabel: data.entryLabel,
        IsOptional: data.isOptional ?? false,
        ArcGroup: data.arcGroup,
        Importance: data.importance,
      },
    });
    
    // Return the created entry with path for media item
    const mediaItemPath = media.d.Path;
    
    return {
      id: String(result.d.Id),
      ...data,
      mediaItemPath,
    };
    }, checkContext);
  }

  // Update a timeline entry
  static async updateTimelineEntry(entryId: string | number, updates: Partial<Omit<TimelineEntry, 'id' | 'mediaItem' | 'timelineId'>>): Promise<void> {
    try {
      await patchContentWithRevision(entryId, {
          Name: updates.name,
          DisplayName: updates.displayName,
          Position: updates.position,
          ChronologicalDate: updates.chronologicalDate,
          ChronologicalDescription: updates.chronologicalDescription,
          ReleaseOrderPosition: updates.releaseOrderPosition,
          Notes: updates.notes,
          EntryLabel: updates.entryLabel,
          IsOptional: updates.isOptional,
          ArcGroup: updates.arcGroup,
          Importance: updates.importance,
      }, updates.revision);
    } catch (error) {
      console.error('Failed to update timeline entry:', error);
      throw error instanceof Error ? error : new Error('Failed to update timeline entry.');
    }
  }

  // Bulk update entry positions
  static async updateEntryPositions(entries: TimelineEntry[]): Promise<void> {
    if (!entries.length) return;
    const checkContext = captureOperationContext();
    const timelineId = entries[0].timelineId;
    if (!Number.isSafeInteger(timelineId) || entries.some(entry => entry.timelineId !== timelineId)) throw new Error('Order must contain occurrences from one timeline');
    await assertOperations(entries.map(entry => ({ target: entry.id, action: 'update' as const })));
    const members = entries.map(entry => {
      const revision = entry.revision || cachedNativeSnapshot(Number(entry.id))?.revision;
      if (!revision) throw new Error('Order has no loaded occurrence revision; reload the timeline');
      return { id: Number(entry.id), revision };
    });
    checkContext();
    const commands = [{ action: 'order', timelineId, entries: members }];
    await applyNativeCommands(commands, checkContext);
    // The UI retains this list after save; attach each post-apply revision to the retained objects.
    const refreshed = await nativeSnapshots(members.map(member => member.id));
    checkContext();
    for (const [index, entry] of entries.entries()) {
      entry.revision = refreshed[index].revision;
      entry.position = index + 1;
    }
    acknowledgeNativeCommands(commands);
  }
}
