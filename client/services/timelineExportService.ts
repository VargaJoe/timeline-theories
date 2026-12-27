import JSZip from 'jszip';
import { TimelineEntryService, type MediaItemRef } from './timelineEntryService';
import { captureOperationContext, reader, readRepositoryBinary, sessionToken } from './displayRepository';
import { repositoryUrl } from '../configuration';
import { BOOK_CONTENT_TYPE, MEDIA_ITEM_CONTENT_TYPE, TIMELINE_CONTENT_TYPE } from '../contentTypes';
import { assertId } from '../domain/content.mjs';
import { mediaLibraryPath, timelinesPath } from '../projectPaths';
import { encodeTimelineArchive, EXCHANGE_LIMITS } from '../domain/exchange.mjs';
import { nativeResponse, NativeApiError } from './nativeApi';

interface ExportResult { blob: Blob; filename: string; skippedImagesCount: number; }
async function downloadImage(media: Record<string, unknown>): Promise<{ data: Blob; contentType: string } | null> {
  const resource = (media.CoverImageBin as MediaItemRef['CoverImageBin'])?.__mediaresource;
  let response: Response;
  if (resource?.media_src) {
    const url = new URL(resource.media_src, repositoryUrl);
    response = await readRepositoryBinary(url, new AbortController().signal, sessionToken());
  } else if (media.CoverImageUrl) {
    // Only the bound gateway may resolve an allowed public cover origin. The
    // browser never forwards its repository credential to the external URL.
    try { response = await nativeResponse('/content/' + Number(media.Id) + '/cover'); }
    catch (error) {
      if (error instanceof NativeApiError && ([401, 403, 409].includes(error.status) && !error.code.startsWith('cover_'))) throw error;
      return null;
    }
  } else return null;
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new Error('Cover read permission was denied');
    return null;
  }
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > EXCHANGE_LIMITS.coverBytes) throw new Error('Cover exceeds the export size limit');
  if (!response.body) return null;
  const reader = response.body.getReader(), chunks: ArrayBuffer[] = []; let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > EXCHANGE_LIMITS.coverBytes) { await reader.cancel(); throw new Error('Cover exceeds the export size limit'); }
      chunks.push(Uint8Array.from(value).buffer);
    }
  } finally { reader.releaseLock(); }
  if (!size) return null;
  const contentType = response.headers.get('content-type') || 'image/jpeg';
  return { data: new Blob(chunks, { type: contentType }), contentType };
}
export async function exportTimelineAsZip(timelineId: number, timelineName: string, parentPath: string): Promise<ExportResult> {
  const checkContext = captureOperationContext();
  const { d: timeline } = await reader.load({
    idOrPath: assertId(timelineId),
    oDataOptions: { metadata: 'no', select: ['Id', 'Type', 'Path'] },
  });
  checkContext();
  if (timeline.Id !== timelineId || timeline.Type !== TIMELINE_CONTENT_TYPE || timeline.Path !== parentPath || !parentPath.startsWith(timelinesPath + '/')) {
    throw new Error('Export target must be the selected local timeline');
  }
  const entries = await TimelineEntryService.listTimelineEntries(timelineId, parentPath, 'position', reader, true);
  checkContext();
  for (const entry of entries) {
    if (entry.path !== parentPath + '/' + entry.name) throw new Error('Export entry is outside the selected timeline');
    const media = entry.mediaItem;
    if (!media || typeof media.Name !== 'string' || !media.Name ||
        typeof media.Path !== 'string' || !media.Path.startsWith(mediaLibraryPath + '/') || !media.Path.endsWith('/' + media.Name) ||
        (media.Type !== MEDIA_ITEM_CONTENT_TYPE && media.Type !== BOOK_CONTENT_TYPE)) {
      throw new Error('Export entry needs a readable local media reference');
    }
  }
  // The archive keeps one file per occurrence, even when several share a cover.
  const covers = new Map<number, Awaited<ReturnType<typeof downloadImage>>>();
  let cachedBytes = 0;
  const encoded = await encodeTimelineArchive(JSZip, timelineName, entries, async media => {
    checkContext();
    const id = assertId(media.Id);
    if (covers.has(id)) return covers.get(id) ?? null;
    const cover = await downloadImage(media);
    checkContext();
    // The encoder can discard unsupported image data after this callback.
    // Keep even those responses within the archive's memory budget.
    if (cachedBytes + (cover?.data.size ?? 0) <= EXCHANGE_LIMITS.totalBytes) {
      cachedBytes += cover?.data.size ?? 0;
      covers.set(id, cover);
    }
    return cover;
  });
  checkContext();
  return { blob: new Blob([Uint8Array.from(encoded.bytes).buffer], { type: 'application/zip' }), filename: encoded.filename, skippedImagesCount: encoded.skippedImagesCount };
}
