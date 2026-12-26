import { useEffect, useRef, useState } from 'react';
import { LazyImage } from './LazyImage';
import { TimelineCover } from './TimelineCover';
import { PosterFan } from './PosterFan';
import { PendingImageRecovery } from './PendingImageRecovery';
import { imageCapabilities, imagePresentation, imageSets, resumeImageSet, deleteImageSet, ImagePreviewSourceSession, ImagePublication, OriginalImageUpload, restoreOriginalPresentation, type ImagePresentation, type ImageSetSummary } from '../services/imageVariantService';
import { captureOperationContext, invalidatePermissions, subscribePermissions } from '../services/sensenet';
import { useSharedAuth } from '../context/useSharedAuth';
import { generateImageVariants, type GeneratedImageSet } from '../utils/imageGenerator';
import type { ImageDescriptor } from '../utils/imageVariants';
import { MAX_POSTER_SOURCES } from '../utils/posterStripLayout.mjs';
import { NativeApiError, type NativeSnapshot } from '../services/nativeApi';
import './ImagePresentationEditor.css';

export interface ImageCandidate { id: number; title: string; url: string; image?: ImageDescriptor; }
interface Props { allowOriginalUpload?: boolean; ownerId: number; kind: 'timeline-composite' | 'media-sizes'; candidates: ImageCandidate[]; originalStored?: boolean; onSaved: (owner: NativeSnapshot) => void | Promise<void>; }
const size = (bytes: number) => `${(bytes / 1024).toFixed(1)} KB`;

export function ImagePresentationEditor({ allowOriginalUpload, ownerId, kind, candidates, originalStored, onSaved }: Props) {
  const auth = useSharedAuth();
  const [permissionEpoch, setPermissionEpoch] = useState(0);
  useEffect(() => subscribePermissions(() => setPermissionEpoch(value => value + 1)), []);
  const subject = JSON.stringify([ownerId, kind, auth.accessToken, auth.user?.Id, auth.user?.sub, auth.isLoading, permissionEpoch]);
  return <ImagePresentationEditorSession key={subject} allowOriginalUpload={allowOriginalUpload} ownerId={ownerId} kind={kind} candidates={candidates} originalStored={originalStored} onSaved={onSaved} />;
}

function ImagePresentationEditorSession({ allowOriginalUpload = true, ownerId, kind, candidates, originalStored = true, onSaved }: Props) {
  const media = kind === 'media-sizes';
  const [ready, setReady] = useState(false), [unavailable, setUnavailable] = useState(false);
  const [current, setCurrent] = useState<ImagePresentation>();
  const [sets, setSets] = useState<ImageSetSummary[]>([]);
  const [selected, setSelected] = useState<number[]>([]), [page, setPage] = useState(0);
  const [generated, setGenerated] = useState<GeneratedImageSet>();
  const [preview, setPreview] = useState<{ set: GeneratedImageSet; url: string }>();
  const previewUrl = preview?.set === generated ? preview?.url : undefined;
  const [busy, setBusy] = useState(false), [status, setStatus] = useState(''), [error, setError] = useState('');
  const [preparing, setPreparing] = useState(false);
  const [terminal, setTerminal] = useState(false);
  const [stoppedConfirmed, setStoppedConfirmed] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined), intent = useRef<ImagePublication | undefined>(undefined);
  const previewOwner = useRef<NativeSnapshot | undefined>(undefined);
  const sourceSession = useRef<ImagePreviewSourceSession>();
  sourceSession.current ??= new ImagePreviewSourceSession(ownerId);
  const originalIntent = useRef<OriginalImageUpload | undefined>(undefined);
  const [originalPending, setOriginalPending] = useState(false);
  const deletionKeys = useRef(new Map<number, string>());
  const unique = candidates.filter((candidate, index, all) => candidate.url && all.findIndex(other => other.id === candidate.id) === index);
  const pool = unique.slice(0, 50);
  const poolKey = pool.map(candidate => candidate.id).join(',');

  useEffect(() => {
    const abort = new AbortController(); let live = true;
    setReady(false); setUnavailable(false); setSelected([]); setGenerated(undefined); intent.current = undefined;
    void imageCapabilities(abort.signal).then(async capability => {
      if (!capability.available) { if (live) setUnavailable(true); return; }
      const image = await imagePresentation(ownerId, abort.signal, true);
      const availableSets = await imageSets(ownerId, abort.signal);
      if (live) { setCurrent(image); setSets(availableSets); if (!media && image.recipe) setSelected(image.recipe.sourceIds); setReady(true); }
    }).catch(caught => { if (live && !abort.signal.aborted) setError(caught instanceof Error ? caught.message : 'Image tools could not be loaded.'); });
    return () => { live = false; abort.abort(); controller.current?.abort(); sourceSession.current?.dispose(); };
  }, [ownerId, media]);
  useEffect(() => { if (media) setSelected(poolKey ? [Number(poolKey.split(',')[0])] : []); }, [media, poolKey]);
  useEffect(() => {
    const blob = generated?.variants.at(-1)?.blob;
    if (!blob || !generated) { setPreview(undefined); return; }
    const url = URL.createObjectURL(blob); setPreview({ set: generated, url });
    return () => URL.revokeObjectURL(url);
  }, [generated]);

  const changeSelection = (ids: number[]) => { if (intent.current) return; setSelected(ids); setGenerated(undefined); setError(''); setStatus(''); };
  async function prepare(ids = selected, draft?: ImageSetSummary) {
    if ((!draft && !ids.length) || busy || intent.current || media && !originalStored) return;
    const checkContext = captureOperationContext();
    controller.current?.abort(); const abort = new AbortController(); controller.current = abort;
    setBusy(true); setPreparing(true); setError(''); setStatus('Checking selected images…'); setGenerated(undefined);
    try {
      if (draft) setStatus('Checking saved images and access…');
      const saved = draft?.ownDraft && draft.generationId ? await resumeImageSet(ownerId, draft.setId, draft.generationId, abort.signal) : undefined;
      checkContext(); abort.signal.throwIfAborted();
      if (draft && !saved) throw new Error('This saved draft is unavailable.');
      const sourceIds = saved?.manifest.sourceIds ?? ids;
      const seed = saved ? saved.manifest.recipe.seed : crypto.getRandomValues(new Uint32Array(1))[0] >>> 1;
      const prepared = await sourceSession.current!.prepare(sourceIds, abort.signal); checkContext();
      previewOwner.current = prepared.owner;
      const result = await generateImageVariants({ kind, sources: prepared.sources, seed, signal: abort.signal, fetchSource: prepared.fetchSource, assertContext: checkContext,
        onProgress: message => { if (!abort.signal.aborted) setStatus(message); } });
      checkContext(); abort.signal.throwIfAborted();
      if (saved) {
        intent.current = new ImagePublication(ownerId, result, kind, prepared.owner, saved);
        setSelected(sourceIds);
        setStatus(`Saved preview ready. ${saved.uploaded.length} of ${result.variants.length} sizes already saved. Continue publication to finish this set.`);
      } else setStatus('Preview ready. Publish when you are happy with it.');
      setGenerated(result);
    } catch (caught) { if (!abort.signal.aborted) { setError(caught instanceof Error ? caught.message : 'Preview could not be prepared.'); setStatus(''); } }
    finally { if (!abort.signal.aborted) { setBusy(false); setPreparing(false); } }
  }
  function randomize() {
    const choices = [...pool], chosen: number[] = [];
    while (choices.length && chosen.length < MAX_POSTER_SOURCES) {
      const value = crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
      chosen.push(choices.splice(Math.floor(value * choices.length), 1)[0].id);
    }
    changeSelection(chosen); void prepare(chosen);
  }
  async function publish() {
    if (!generated || busy) return;
    const abort = new AbortController(); controller.current = abort;
    if (!previewOwner.current) { setError('Prepare a new preview before publishing.'); return; }
    intent.current ??= new ImagePublication(ownerId, generated, kind, previewOwner.current);
    setBusy(true); setError(''); setTerminal(false); setStoppedConfirmed(false);
    try {
      const owner = await intent.current.publish(abort.signal, setStatus);
      const image = await imagePresentation(ownerId, abort.signal, true);
      if (abort.signal.aborted) return;
      await onSaved(owner); setCurrent(image); intent.current = undefined; setGenerated(undefined); setStatus('Published. The original images are preserved.'); invalidatePermissions();
    } catch (caught) { if (!abort.signal.aborted) {
      const blockedBeforeWrite = intent.current?.blockedBeforeWrite === true;
      const beforeDispatch = !intent.current?.hasStartedMutation;
      const uncertain = caught instanceof NativeApiError && caught.details && typeof caught.details === 'object' && 'uncertain' in caught.details && caught.details.uncertain === true;
      const confirmed = caught instanceof NativeApiError && [400, 403, 409].includes(caught.status) && !uncertain && !caught.transportFailure &&
        ['revision_conflict', 'image_source_changed', 'image_source_not_public', 'image_owner_privacy_conflict', 'image_storage_collision', 'image_set_state', 'image_stale', 'image_draft_changed', 'permission_denied', 'backend_denied', 'image_integrity', 'invalid_image_asset', 'function_deadline', 'image_publication_abandoned', 'image_publication_not_prepared', 'image_step_failed'].includes(caught.code) && !caught.applyResult?.retrySamePlan && !caught.applyResult?.uncertainTargets?.length;
      if (blockedBeforeWrite) { intent.current = undefined; previewOwner.current = undefined; setGenerated(undefined); }
      else if (beforeDispatch) intent.current = undefined;
      const ownUnfinished = caught instanceof NativeApiError && caught.code === 'pending_recovery_required';
      const next = blockedBeforeWrite ? ' This publication step was blocked before writing. You can change the selection and prepare a new preview after resolving your saved attempt or the current content change.'
        : beforeDispatch ? ' No image changes were sent. You can retry or change the selection.'
        : confirmed ? ' Choose Start a new preview to use the current images.'
        : !intent.current?.recovery ? ' Retry publication to check this same attempt. If you reopen the editor, look for your saved draft.'
        : ' Check the saved outcome below. If the saved step is confirmed, retry publication to continue. Keep this selection until recovery confirms the outcome or you close the failed attempt.';
      const message = blockedBeforeWrite ? ownUnfinished ? 'An unfinished publication or a conflicting content change needs recovery. Check your saved attempts under “Recover an unfinished publication”.'
        : 'A content change is being published. Prepare a new preview when it finishes.'
        : caught instanceof Error ? caught.message : 'Publication could not finish.';
      setTerminal(confirmed); setError(message + next); setStatus('');
    } }
    finally { if (!abort.signal.aborted) setBusy(false); }
  }
  async function recoverPublication(abandon = false) {
    const publication = intent.current;
    if (!publication?.recovery || busy || abandon && !stoppedConfirmed) return;
    const abort = new AbortController(); controller.current = abort;
    setBusy(true); setError(''); setStatus('Checking the saved publication…');
    try {
      const result = await publication.recover(abort.signal, stoppedConfirmed, abandon);
      if (abort.signal.aborted) return;
      if (!result.pending && (result.abandoned || result.failure || result.notPrepared)) {
        setTerminal(true); setStatus('The previous attempt is closed. Original images, published images and unfinished copies are preserved. Start a new preview to continue.');
      } else if (!result.pending && result.confirmed) setStatus('The saved step is confirmed. Retry publication to continue the same image set.');
      else setError('The outcome is still unconfirmed. No repository write was repeated. Verify the original request has stopped before closing this attempt.');
    } catch (caught) { if (!abort.signal.aborted) { setError(caught instanceof Error ? caught.message : 'Publication recovery could not finish.'); setStatus(''); } }
    finally { if (!abort.signal.aborted) setBusy(false); }
  }
  async function restore() {
    if (busy || intent.current) return;
    setBusy(true); setError('');
    try { const owner = await restoreOriginalPresentation(ownerId); await onSaved(owner); setCurrent(await imagePresentation(ownerId)); setStatus('Original presentation restored.'); invalidatePermissions(); }
    catch (caught) { setError(caught instanceof Error ? caught.message : 'Could not restore the original presentation.'); }
    finally { setBusy(false); }
  }
  const inactive = sets.filter(set => set.deletable && set.state === 'inactive');
  const drafts = sets.filter(set => set.ownDraft && set.state === 'draft');
  async function cleanup(draft?: ImageSetSummary) {
    const unused = draft ? [draft] : inactive;
    if (busy || !unused.length || intent.current || !window.confirm(draft ? `Permanently delete saved draft #${draft.setId}? You will lose the ability to resume it. Original and published images are kept.` : `Permanently delete ${unused.length} unused generated image set(s)? Original images and the published set are kept.`)) return;
    const checkContext = captureOperationContext(); setBusy(true); setError('');
    try {
      for (const set of unused) {
        checkContext();
        let key = deletionKeys.current.get(set.setId);
        if (!key) { key = crypto.randomUUID(); deletionKeys.current.set(set.setId, key); }
        await deleteImageSet(ownerId, set.setId, key);
      }
      checkContext(); setSets(await imageSets(ownerId)); setStatus('Unused generated copies deleted. Original images are preserved.');
    } catch (caught) { setError(caught instanceof Error ? caught.message : 'Cleanup could not finish. Retry continues the same deletions.'); }
    finally { setBusy(false); }
  }
  async function uploadOriginal(file?: File) {
    if (busy) return;
    if (file) originalIntent.current ??= new OriginalImageUpload(ownerId, file);
    if (!originalIntent.current) return;
    const abort = new AbortController(); controller.current = abort; setBusy(true); setOriginalPending(true); setError(''); setStatus('Uploading the original image…');
    try {
      const owner = await originalIntent.current.upload(abort.signal);
      if (abort.signal.aborted) return;
      await onSaved(owner); setStatus('Original uploaded. You can now prepare its image sizes.'); invalidatePermissions();
    } catch (caught) { if (!abort.signal.aborted) { setError((caught instanceof Error ? caught.message : 'Original upload could not finish.') + ' Retry uses the same saved upload.'); setStatus(''); } }
    finally { if (!abort.signal.aborted) setBusy(false); }
  }
  if (unavailable) return <section className="image-editor"><h3>{media ? 'Image sizes' : 'List cover'}</h3><p>Image optimization is not available in this repository yet.</p></section>;
  return <section className="image-editor" aria-busy={busy}>
    <header><div><h3>{media ? 'Image sizes' : 'List cover'}</h3><p>{media ? 'Prepare smaller copies for cards and detail views. Your original stays intact.' : `Choose up to ${MAX_POSTER_SOURCES} posters in display order, then preview and publish one compact list image.`}</p></div><span className="image-editor-state">{intent.current ? busy ? 'Publishing…' : 'Publication paused' : current?.state === 'active' ? 'Published' : current?.state === 'stale' ? 'Regeneration needed' : 'Original presentation'}</span></header>
    {!ready && !error && <p role="status">Loading image tools…</p>}
    {ready && <>
      <p>Published images use this item's access permissions. Regenerate after changing the original artwork.</p>
      {!media && <>
        <div className="image-editor-toolbar"><button type="button" disabled={busy || !!intent.current || !pool.length} onClick={randomize}>Random selection</button><span>From the first {pool.length} available images. Selection is saved when published.</span></div>
        <div className="image-editor-candidates">{pool.slice(page * 10, (page + 1) * 10).map(candidate => {
          const order = selected.indexOf(candidate.id);
          return <label key={candidate.id} className={order >= 0 ? 'selected' : ''}>
            <input type="checkbox" checked={order >= 0} disabled={busy || !!intent.current || order < 0 && selected.length >= MAX_POSTER_SOURCES} onChange={() => changeSelection(order >= 0 ? selected.filter(id => id !== candidate.id) : [...selected, candidate.id])} />
            <div className="image-editor-thumb"><LazyImage src={candidate.url} image={candidate.image} alt="" style={{ objectFit: 'cover' }} /></div><span>{candidate.title}</span>{order >= 0 && <b>{order + 1}</b>}
          </label>;
        })}</div>
        {pool.length > 10 && <div className="image-editor-pager"><button type="button" disabled={page === 0 || busy} onClick={() => setPage(value => value - 1)}>Previous</button><span>{page + 1} / {Math.ceil(pool.length / 10)}</span><button type="button" disabled={(page + 1) * 10 >= pool.length || busy} onClick={() => setPage(value => value + 1)}>Next</button></div>}
        {!!selected.length && <ol className="image-editor-order">{selected.map((id, index) => <li key={id}>{unique.find(candidate => candidate.id === id)?.title || `Media #${id}`}<button type="button" aria-label="Move poster left" disabled={busy || !!intent.current || index === 0} onClick={() => { const ids = [...selected]; [ids[index - 1], ids[index]] = [ids[index], ids[index - 1]]; changeSelection(ids); }}>←</button><button type="button" aria-label="Move poster right" disabled={busy || !!intent.current || index === selected.length - 1} onClick={() => { const ids = [...selected]; [ids[index + 1], ids[index]] = [ids[index], ids[index + 1]]; changeSelection(ids); }}>→</button><button type="button" aria-label="Remove poster" disabled={busy || !!intent.current} onClick={() => changeSelection(selected.filter(value => value !== id))}>Remove</button></li>)}</ol>}
      </>}
      {!generated && (!pool.length || media && !originalStored) && <p>Upload a PNG, JPEG or WebP original first. Linked images are preserved, but sizes are generated from originals stored in this repository.</p>}
      {media && !originalStored && allowOriginalUpload && <div className="image-editor-toolbar"><label>Upload original <input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy || originalPending} onChange={event => { const file = event.target.files?.[0]; if (file) void uploadOriginal(file); }} /></label><span>The selected original is saved immediately, without resizing.</span>{originalPending && <button type="button" disabled={busy} onClick={() => void uploadOriginal()}>Retry original upload</button>}</div>}
      <div className={'image-editor-preview ' + (media ? 'media' : 'timeline')}>
        {previewUrl ? media ? <img src={previewUrl} alt="Generated image preview" />
          : <PosterFan source={previewUrl} count={preview!.set.recipe.sourceIds.length} label="Generated image preview" />
          : current?.state === 'active' ? media ? <LazyImage src="" image={current} alt="Published image" style={{ objectFit: 'contain' }} />
            : <TimelineCover image={current} label="Published image" />
            : <span>{current?.state === 'stale' ? 'Source images changed. Prepare a new preview.' : media ? 'Image size preview' : 'List cover preview'}</span>}
      </div>
      {generated && <ul className="image-editor-sizes">{generated.variants.map(variant => <li key={variant.name}>{variant.width} × {variant.height} · {variant.mimeType.replace('image/', '')} · {size(variant.byteLength)}</li>)}</ul>}
      <div className="image-editor-actions"><button type="button" disabled={busy || !!intent.current || !selected.length || media && !originalStored} onClick={() => void prepare()}>{media ? 'Prepare sizes' : 'Generate preview'}</button><button type="button" className="primary" disabled={busy || !generated || terminal} onClick={() => void publish()}>{intent.current?.resumed && !error ? 'Continue publication' : intent.current ? 'Retry publication' : 'Publish'}</button>{current?.state !== 'legacy' && current?.state !== undefined && <button type="button" disabled={busy || !!intent.current} onClick={() => void restore()}>Use original presentation</button>}</div>
      {preparing && <button type="button" onClick={() => { controller.current?.abort(); sourceSession.current?.dispose(); sourceSession.current = new ImagePreviewSourceSession(ownerId); setPreparing(false); setBusy(false); setStatus('Preview cancelled. You can change the selection or try again.'); }}>Cancel preview</button>}
      {terminal && <button type="button" disabled={busy} onClick={() => { intent.current = undefined; previewOwner.current = undefined; setGenerated(undefined); setTerminal(false); setError(''); setStatus('Choose the current images and prepare a new preview. Your saved drafts are listed separately.'); void imageSets(ownerId).then(setSets).catch(() => {}); }}>Start a new preview</button>}
      {!terminal && intent.current?.recovery && <div className="image-editor-recovery">
        <p>Check the saved outcome before starting another image set. Closing a failed attempt keeps all existing images and does not repeat the upload.</p>
        <details><summary>Request reference for the operator</summary><code>{intent.current.recovery.stoppedRequestId}</code></details>
        <label><input type="checkbox" checked={stoppedConfirmed} disabled={busy} onChange={event => setStoppedConfirmed(event.target.checked)} /> I verified this exact server request has stopped. A timeout alone does not confirm it.</label>
        <div className="image-editor-actions"><button type="button" disabled={busy} onClick={() => void recoverPublication()}>Check saved outcome</button><button type="button" disabled={busy || !stoppedConfirmed} onClick={() => void recoverPublication(true)}>Close failed attempt</button></div>
      </div>}
      {drafts.map(draft => <div key={draft.setId} className="image-editor-toolbar">
        <span>Saved draft #{draft.setId}</span>
        <button type="button" disabled={busy || !!intent.current || originalPending} onClick={() => void prepare([], draft)}>{media ? 'Resume saved sizes' : 'Resume saved cover'}</button>
        {draft.deletable && <button type="button" disabled={busy || !!intent.current} onClick={() => void cleanup(draft)}>Delete this draft</button>}
      </div>)}
      {!!inactive.length && <div className="image-editor-toolbar"><button type="button" disabled={busy || !!intent.current} onClick={() => void cleanup()}>Delete unused copies</button><span>{inactive.length} inactive image set(s). Published and original images are kept.</span></div>}
      <PendingImageRecovery disabled={busy || !!intent.current} onResolved={() => {
        setError('');
        void imageSets(ownerId).then(setSets).catch(() => setError('Reopen the editor to refresh your saved drafts.'));
      }} />
    </>}
    {status && <p role="status">{status}</p>}{error && <p role="alert" className="image-editor-error">{error}</p>}
  </section>;
}
