import { assertId, DomainError } from '../domain/content.mjs';
import { filters, sdkPath, snClient } from './sn-client.mjs';
import { permissionActions } from './repository.mjs';
import { resolveProviderKeys } from './provider-secrets.mjs';
import { createProviderService } from './providers.mjs';
import { lookupBook } from './book-match.mjs';

const identityFields = ['Id', 'DisplayName', 'Title', 'Subtitle', 'MediaType', 'ExternalLinks',
  'Year', 'ReleaseDate', 'Type', 'Author', 'PublicationYear', 'ISBN'];

export function mediaIdentity(row) {
  const values = {};
  for (const field of identityFields) {
    const value = row[field];
    if (value != null) values[field] = field === 'MediaType' && Array.isArray(value) ? value[0] : value;
  }
  return values;
}

// Ask stock SenseNet for both readable targets and the item's Edit descriptor.
// Explicitly project the identity fields and action flags instead of SDK defaults.
async function savedMedia(repo, id, baseline) {
  const { d } = await snClient(repo).loadCollection({
    path: sdkPath(repo.paths.root),
    oDataOptions: {
      query: '+(Id:' + id + ' Path:' + JSON.stringify(repo.paths.media) + ')' + filters,
      metadata: 'no', expand: ['Actions'], top: 2,
      select: [...identityFields, 'Path', 'VersionId', 'ModificationDate', 'Actions/Name', 'Actions/Forbidden'],
    },
  });
  const rows = Array.isArray(d?.results) ? d.results : [];
  const library = rows.find(row => row?.Path === repo.paths.media);
  const item = rows.find(row => row?.Id === id);
  if (!library || !item || rows.length !== 2 || !Number.isSafeInteger(library.Id) ||
      repo.config.readOnly || permissionActions(item.Actions).get('Edit') !== true) {
    throw new DomainError('permission_denied', 'The selected work is unavailable for editing.', 403);
  }
  repo.scope(library, { parent: true });
  repo.scope(item, { expectedType: 'MediaItem' });
  if (baseline && ((item.VersionId ?? null) !== baseline.VersionId || item.ModificationDate !== baseline.ModificationDate))
    throw new DomainError('revision_conflict', 'The work changed. Refresh the data quality report.', 409);
  return mediaIdentity(item);
}

export async function lookupSavedMedia(context, config, input) {
  const mediaItem = await savedMedia(context.repo, assertId(input?.mediaItem?.Id), input.baseline);
  const book = mediaItem.Type === 'BookMediaItem' || mediaItem.MediaType === 'book';
  const operation = book ? 'books.search' : 'media.lookup';
  const request = { mediaItem, preferredSources: input.preferredSources };
  // One authenticated invocation, no stored job. Recheck a scoped grant locally
  // before each external dispatch and again before returning the proposal.
  const beforeFetch = context.checkGrant;
  const keys = await resolveProviderKeys(context, config, operation, request, beforeFetch);
  const service = createProviderService({ keys });
  const options = { beforeFetch, signal: config.signal };
  const data = book
    ? await lookupBook(service, mediaItem, input.bookSources ?? ['openlibrary'], options)
    : await service.execute(operation, request, options);
  await context.checkGrant();
  return data;
}
