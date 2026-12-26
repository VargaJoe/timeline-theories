import { assertId, assertMembership, projectPaths, safeName } from '../domain/content.mjs';
import { coverMimeType, EXCHANGE_LIMITS, getExtensionFromContentType } from '../domain/exchange.mjs';
import { projectRoot } from '../projectPaths';
import { captureOperationContext, reader } from './displayRepository';
import { UnconfirmedWrite, withEditorClient } from './snEditor';

type CoverType = 'Timeline' | 'MediaItem' | 'BookMediaItem';
type Owner = { Id: number; ParentId: number; Name: string; Path: string; Type: string };

export async function uploadEditorCover(id: number, file: File, type: CoverType): Promise<void> {
  const check = captureOperationContext();
  assertId(id);
  if (!file.size || file.size > EXCHANGE_LIMITS.coverBytes || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Cover must be PNG, JPEG or WebP, at most 10 MiB.');
  }
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  let mime: string;
  try { mime = coverMimeType(header); }
  catch { throw new Error('Invalid PNG, JPEG or WebP cover.'); }
  if (mime !== file.type) throw new Error('Cover data does not match the image type.');
  check();
  const { d: owner } = await reader.load<Owner>({
    idOrPath: id, oDataOptions: { metadata: 'no', select: ['Id', 'ParentId', 'Name', 'Path', 'Type'] },
    requestInit: { cache: 'no-store' },
  });
  check();
  assertMembership(owner, projectPaths(projectRoot));
  if (owner.Id !== id || owner.Type !== type || !['Timeline', 'MediaItem', 'BookMediaItem'].includes(type) ||
      !owner.Path.endsWith('/' + safeName(owner.Name))) throw new Error('Invalid cover target.');
  const parentPath = String(assertId(owner.ParentId));
  const binary = new File([file], 'cover.' + getExtensionFromContentType(file.type), { type: file.type });

  await withEditorClient(async client => {
    // client-core 4.2 ignores UploadOptions.body. Pin the existing owner on the
    // SDK's multipart request so the filename cannot select a sibling item.
    const send = client.fetch.bind(client);
    client.fetch = (input, init) => {
      if (!(init?.body instanceof FormData)) throw new Error('Unexpected cover upload request.');
      init.body.set('ContentId', String(id));
      return send(input, init);
    };
    const result = await client.upload.uploadNonChunked({
      parentPath, file: binary, fileName: owner.Name, contentTypeName: type,
      binaryPropertyName: 'CoverImageBin', overwrite: true,
    });
    if (result.Id !== id || result.Type !== type || result.Name !== owner.Name ||
        result.Url !== owner.Path || result.Length !== file.size) throw new UnconfirmedWrite();
  }, id);
}

export function uploadMediaCover(media: { Id: number; Type?: string }, file: File) {
  if (media.Type !== 'MediaItem' && media.Type !== 'BookMediaItem') throw new Error('Reload the media item before uploading.');
  return uploadEditorCover(media.Id, file, media.Type);
}
