import { nativeResponse } from './nativeApi';
import { captureOperationContext } from './sensenet';

export interface PendingImagePublication {
  operationId: string;
  ownerId: number;
  title: string;
  action: 'image-draft' | 'image-variant';
  idempotencyKey: string;
  requestIds: string[];
  requestReferenceRequired?: boolean;
}
export interface ImageRecoveryResult {
  operationId: string;
  operatorMustConfirmStopped?: boolean;
  stoppedRequestId?: string;
  confirmed?: boolean;
  pending: boolean;
  abandoned?: boolean;
  notPrepared?: boolean;
  failure?: { code: string; message?: string };
  repositoryWrites: number;
}
export interface PendingImageDiscovery {
  data: PendingImagePublication[];
  account: { id: number; name: string };
  pendingState: 'clear' | 'recoverable' | 'unavailable';
  unsupportedPending?: true;
}

// Discovery is explicit and never polls. The server returns only the current
// backend user's operations and checks current owner write access.
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export async function pendingImagePublications(signal: AbortSignal): Promise<PendingImageDiscovery> {
  const check = captureOperationContext(); check(); signal.throwIfAborted();
  const response = await nativeResponse('/images/recovery/pending', { signal, cache: 'no-store' });
  let value: unknown;
  try { value = await response.json(); } catch { throw new Error('The saved publication references could not be read. Retry the check; no recovery was sent.'); }
  check(); signal.throwIfAborted();
  const envelope = value as PendingImageDiscovery | undefined, items = envelope?.data, account = envelope?.account;
  if (!response.ok || !envelope || typeof envelope !== 'object' || Array.isArray(envelope)
    || Object.keys(envelope).some(key => !['data', 'account', 'pendingState', 'unsupportedPending'].includes(key))
    || !account || typeof account !== 'object' || Array.isArray(account) || Object.keys(account).some(key => !['id', 'name'].includes(key))
    || !Number.isSafeInteger(account.id) || account.id < 1 || typeof account.name !== 'string' || account.name.length > 500
    || !['clear', 'recoverable', 'unavailable'].includes(envelope.pendingState)
    || envelope.unsupportedPending !== undefined && envelope.unsupportedPending !== true
    || !Array.isArray(items) || items.length > 100 || items.some(item => !item || typeof item !== 'object'
    || Object.keys(item).some(key => !['operationId', 'ownerId', 'title', 'action', 'idempotencyKey', 'requestIds', 'requestReferenceRequired'].includes(key))
    || !uuid(item.operationId) || !Number.isSafeInteger(item.ownerId) || item.ownerId < 1 || !['image-draft', 'image-variant'].includes(item.action)
    || typeof item.title !== 'string' || item.title.length > 500 || typeof item.idempotencyKey !== 'string'
    || !uuid(item.idempotencyKey.slice(0, 36)) || (item.action === 'image-draft' ? item.idempotencyKey.slice(36) !== ':draft' : !/^:w[1-9][0-9]{0,3}$/.test(item.idempotencyKey.slice(36)))
    || !Array.isArray(item.requestIds) || item.requestIds.length > 200 || item.requestIds.some((id: unknown) => !uuid(id))
    || new Set(item.requestIds).size !== item.requestIds.length || item.requestReferenceRequired !== undefined && item.requestReferenceRequired !== true
    || item.requestReferenceRequired === true && item.requestIds.length !== 0)
    || new Set(items.map(item => item.operationId)).size !== items.length
    || (envelope.pendingState === 'recoverable') !== (items.length > 0)
    || envelope.pendingState === 'clear' && envelope.unsupportedPending === true) throw new Error('The saved publication references could not be read. Retry the check; no recovery was sent.');
  return envelope;
}

export async function recoverPendingImage(publication: PendingImagePublication, signal: AbortSignal,
  options: { requestId?: string; confirmStopped?: boolean; abandon?: boolean } = {}): Promise<ImageRecoveryResult> {
  const check = captureOperationContext(); check(); signal.throwIfAborted();
  if (options.abandon && (!options.confirmStopped || !options.requestId)) throw new Error('Verify the original server request has stopped before closing it.');
  const body = { operationId: publication.operationId,
    ...(options.confirmStopped ? { confirmStopped: true, stoppedRequestId: options.requestId } : {}),
    ...(options.abandon ? { abandon: true } : {}) };
  const response = await nativeResponse('/images/recovery', { method: 'POST', headers: { 'Idempotency-Key': publication.idempotencyKey },
    body: JSON.stringify(body), signal }, { pendingImageRecoveryId: publication.operationId });
  const result = await response.json() as ImageRecoveryResult;
  check(); signal.throwIfAborted();
  if (!result || result.operationId !== publication.operationId || result.repositoryWrites !== 0 || typeof result.pending !== 'boolean'
    || result.operatorMustConfirmStopped && (!result.pending || !uuid(result.stoppedRequestId))
    || result.abandoned && (result.pending || result.confirmed || result.failure?.code !== 'image_publication_abandoned')
    || !response.ok && !(response.status === 409 && result.pending)) throw new Error('The saved publication could not be verified. Its original reference has been kept.');
  return result;
}
