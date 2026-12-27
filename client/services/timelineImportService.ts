import { lastContentPage } from './contentValues';
import JSZip from 'jszip';
import { acknowledgeNativeCommands, applyNativeCommands, nativeCoverPayload, nativeSnapshots, NativeApiError } from './nativeApi';
import type { NativeCommand, NativeApplyResult } from './nativeApi';
import { reader, assertOperations, captureOperationContext } from './sensenet';
import type { Operation } from './sensenet';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { decodeTimelineArchive, entryFieldsFromRow, coverMimeType } from '../domain/exchange.mjs';

interface ImportResult { entriesCreated: number; entriesUpdated: number; entriesSkipped: number; errors: string[]; }
// Import only needs the occurrence names to distinguish updates from creates.
async function occurrenceIds(parentPath: string) {
  const check = captureOperationContext();
  const ids = new Map<string, number>();
  for (;;) {
    check();
    const { d } = await reader.loadCollection({
      path: parentPath, requestInit: { cache: 'no-store' },
      oDataOptions: { query: '+TypeIs:TimelineEntry +Hidden:0', metadata: 'no',
        select: ['Id', 'Name'], orderby: ['Id'], top: 100, skip: ids.size },
    });
    check();
    for (const row of d.results) {
      if (ids.has(row.Name)) throw new Error('Timeline contains ambiguous occurrence Names');
      ids.set(row.Name, row.Id);
    }
    if (lastContentPage(d, ids.size, 100)) return ids;
  }
}

export async function prepareTimelineImport(zipFile: File, timelineId: number, parentPath: string) {
  const checkContext = captureOperationContext();
  if (!parentPath.startsWith(timelinesPath + '/')) throw new Error('Import target must be a local timeline');
  const { entries, covers } = await decodeTimelineArchive(JSZip, zipFile);
  checkContext();
  const byName = await occurrenceIds(parentPath);
  const targets = new Set([timelineId]);
  for (const entry of entries) {
    targets.add(Number(entry.mediaId));
    const previous = byName.get(entry.entryName);
    if (previous !== undefined) targets.add(previous);
  }
  checkContext();
  const approved = new Map((await nativeSnapshots([...targets], { includeImages: false })).map(row => [row.Id, row]));
  checkContext();
  const parent = approved.get(timelineId);
  if (parent?.Type !== 'Timeline' || parent.Path !== parentPath) throw new Error('Import target must be the selected local timeline');
  const coverByMedia = new Map<number, { bytes: Uint8Array; filename: string }>();
  const operations: Operation[] = [];
  const plan = entries.map(entry => {
    const mediaId = Number(entry.mediaId);
    const media = approved.get(mediaId);
    if (!media?.Path.startsWith(mediaLibraryPath + '/') || !['MediaItem', 'BookMediaItem'].includes(media.Type)) throw new Error('Archive media reference is outside this library');
    const previous = byName.get(entry.entryName);
    if (previous !== undefined) {
      const row = approved.get(previous);
      if (row?.Type !== 'TimelineEntry' || row.Path !== parentPath + '/' + entry.entryName || row.MediaItem !== mediaId) throw new Error('Archive reference conflicts with the existing occurrence');
    }
    const fields = entryFieldsFromRow(entry, { displayName: typeof media.DisplayName === 'string' ? media.DisplayName : undefined });
    operations.push(previous ? { target: previous, action: 'update' } : { target: parentPath, action: 'create', contentType: 'TimelineEntry' });
    if (entry.coverImageFilename) {
      const bytes = covers.get(entry.coverImageFilename)!;
      const previousCover = coverByMedia.get(mediaId);
      if (previousCover && (previousCover.bytes.length !== bytes.length || bytes.some((byte, index) => byte !== previousCover.bytes[index]))) throw new Error('Archive assigns conflicting covers to the same media item');
      if (!previousCover) {
        coverByMedia.set(mediaId, { bytes, filename: entry.coverImageFilename });
        operations.push({ target: mediaId, action: 'upload' });
      }
    }
    return { previous, fields };
  });
  const commands: NativeCommand[] = [];
  for (const [mediaId, cover] of coverByMedia) {
    const payload = await nativeCoverPayload(new Blob([Uint8Array.from(cover.bytes).buffer], { type: coverMimeType(cover.bytes) }), cover.filename);
    checkContext();
    commands.push({ action: 'cover', targetId: mediaId, expectedRevision: approved.get(mediaId)!.revision, ...payload });
  }
  for (const { fields, previous } of plan) {
    commands.push(previous ? { action: 'update', targetId: previous, expectedRevision: approved.get(previous)!.revision, fields } :
      { action: 'create', type: 'TimelineEntry', parentId: timelineId, fields: { ...fields, IsOptional: false } });
  }
  const entryCounts = (receipt: NativeApplyResult): ImportResult => {
    const result: ImportResult = { entriesCreated: 0, entriesUpdated: 0, entriesSkipped: 0, errors: [] };
    for (const completed of receipt.completed) {
      const command = completed.index === undefined ? undefined : commands[completed.index];
      if (command?.action === 'create') result.entriesCreated++;
      if (command?.action === 'update') result.entriesUpdated++;
    }
    result.entriesSkipped = plan.length - result.entriesCreated - result.entriesUpdated;
    return result;
  };
  checkContext();
  await assertOperations(operations);
  let executed = false;
  // The exposed preview cannot mutate the private operations, prepared bytes or target plan.
  return { operations: operations.map(operation => ({ ...operation })), execute: async (): Promise<ImportResult> => {
    checkContext();
    if (executed) throw new Error('Import plan has already been executed');
    executed = true;
    const currentNames = await occurrenceIds(parentPath);
    checkContext();
    for (const item of plan) if (currentNames.get(String(item.fields.Name)) !== item.previous) throw new Error('Timeline occurrences changed after preparation; prepare the archive again');
    for (const current of await nativeSnapshots([...targets], { includeImages: false })) {
      const expected = approved.get(current.Id);
      if (!expected || current.revision !== expected.revision || current.ModificationDate !== expected.ModificationDate) {
        throw new Error('Import target changed after preparation; prepare the archive again');
      }
    }
    checkContext();
    await assertOperations(operations);
    checkContext();
    if (!commands.length) return { entriesCreated: 0, entriesUpdated: 0, entriesSkipped: 0, errors: [] };
    let receipt: NativeApplyResult;
    try { receipt = await applyNativeCommands(commands, checkContext); }
    catch (error) {
      if (error instanceof NativeApiError && error.applyResult) {
        const counts = entryCounts(error.applyResult);
        const uncertain = 'retrySamePlan' in error.applyResult && error.applyResult.retrySamePlan === true;
        error.message = `Import stopped: ${counts.entriesCreated} entries created, ${counts.entriesUpdated} updated, ${counts.entriesSkipped} ${uncertain ? 'without a confirmed result' : 'not applied'}. ${error.message} ${uncertain ? 'Resolve the pending application operation before starting another import.' : 'Reload the timeline before retrying.'}`;
      }
      throw error;
    }
    acknowledgeNativeCommands(commands);
    return entryCounts(receipt);
  } };
}
