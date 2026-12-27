import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from '../client/node_modules/typescript/lib/typescript.js';

const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
const react = moduleUrl(`
export const useState=value=>globalThis.__editorPreviewHooks.state(value);
export const useRef=value=>globalThis.__editorPreviewHooks.ref(value);
export const useEffect=(fn,deps)=>globalThis.__editorPreviewHooks.effect(fn,deps);
`);
const jsx = moduleUrl('export const jsx=(type,props,key)=>({type,props:{...props,key}});export const jsxs=jsx;export const Fragment="Fragment";');
const widget = name => moduleUrl(`export const ${name}='${name}';`);
const forbidden = '()=>{throw Error("Preview tests must not write or fetch image bytes");}';
const services = moduleUrl(`
export const imageCapabilities=async()=>({available:globalThis.__editorPreviewState.available??true});
export const editorImagePresentation=async(...args)=>globalThis.__editorPreviewState.presentation(...args);
export const imageSets=async(...args)=>globalThis.__editorPreviewState.drafts(...args);
export const resumeImageSet=async(...args)=>globalThis.__editorPreviewState.resume(...args);
export const deleteImageSet=${forbidden},restoreOriginalPresentation=(...args)=>globalThis.__editorPreviewState.restoreOriginal(...args);
export class ImagePreviewSourceSession{
  constructor(ownerId){this.ownerId=ownerId;globalThis.__editorPreviewState.sourceSessions.push(this);}
  async prepare(ids,signal){const state=globalThis.__editorPreviewState;state.sourcePrepares.push({ownerId:this.ownerId,ids:[...ids],signal});return{owner:{Id:this.ownerId,revision:'fixture-revision'},sources:ids.map(id=>({id})),fetchSource:${forbidden}};}
  dispose(){this.disposed=true;}
}
export class ImagePublication{constructor(){const publication=globalThis.__editorPreviewState.publication;if(!publication)throw Error('Publication is forbidden in preview tests');return publication;}}
export class OriginalImageUpload{constructor(){throw Error('Upload is forbidden in preview tests');}}
`);
const imports = {
  react, 'react/jsx-runtime': jsx, './LazyImage': widget('LazyImage'), './PosterFan': widget('PosterFan'), './TimelineCover': widget('TimelineCover'),
  './PendingImageRecovery': widget('PendingImageRecovery'),
  '../services/imageVariantService': services,
  '../services/sensenet': moduleUrl(`export const captureOperationContext=()=>()=>{};export const invalidatePermissions=()=>globalThis.__editorPreviewState.invalidate();
export const subscribePermissions=listener=>{const state=globalThis.__editorPreviewState;state.listeners.add(listener);return()=>state.listeners.delete(listener);};`),
  '../context/useSharedAuth': moduleUrl('export const useSharedAuth=()=>({accessToken:"fixture-owner",user:{sub:"fixture-owner"},isLoading:false});'),
  '../utils/imageGenerator': moduleUrl('export const generateImageVariants=input=>globalThis.__editorPreviewState.generate(input);'),
  '../utils/posterStripLayout.mjs': new URL('../client/utils/posterStripLayout.mjs', import.meta.url).href,
  '../services/nativeApi': moduleUrl('export class NativeApiError extends Error{};'),
};
let compiled = ts.transpileModule(fs.readFileSync(new URL('../client/components/ImagePresentationEditor.tsx', import.meta.url), 'utf8')
  .replace("import './ImagePresentationEditor.css';", ''), { compilerOptions: {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
for (const [name, target] of Object.entries(imports)) compiled = compiled.replaceAll(`from '${name}'`, `from '${target}'`).replaceAll(`from "${name}"`, `from '${target}'`);
const { ImagePresentationEditor } = await import(moduleUrl(compiled));
const tick = () => new Promise(resolve => setImmediate(resolve));
function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (!Array.isArray(tree) && predicate(tree)) return tree;
  for (const child of Array.isArray(tree) ? tree : [tree.props?.children]) { const result = find(child, predicate); if (result) return result; }
}
const preview = tree => find(tree, node => node.props?.className?.startsWith('image-editor-preview '));
const byType = (tree, type) => find(tree, node => node.type === type);
const button = (tree, label) => { const result = find(tree, node => node.type === 'button' && node.props.children === label); assert.ok(result, `missing ${label}`); assert.equal(result.props.disabled, false); return result; };

// The public component and its single stateful session run in order; leaf image
// widgets stay inert. Pending effects coalesce so render-before-effects is testable.
function host(props) {
  const slots = [], effects = new Map(); let cursor = 0, dirty = true;
  const hooks = {
    state(initial) { const index = cursor++; slots[index] ??= { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, update => { const value = typeof update === 'function' ? update(slots[index].value) : update; if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; } }]; },
    ref(initial) { return slots[cursor++] ??= { current: initial }; },
    effect(run, deps) { const index = cursor++; if (!slots[index] || deps.some((value, i) => !Object.is(value, slots[index].deps[i]))) {
      slots[index] = { ...slots[index], deps }; effects.set(index, run);
    } },
  };
  return {
    render() { cursor = 0; globalThis.__editorPreviewHooks = hooks; const session = ImagePresentationEditor(props); return session.type(session.props); },
    flush() { for (let pass = 0; pass < 20; pass++) { dirty = false; const tree = this.render(); const pending = [...effects]; effects.clear();
      for (const [index, run] of pending) { slots[index].cleanup?.(); slots[index].cleanup = run(); }
      if (!dirty) return tree;
    } throw Error('preview hook host did not settle'); },
    unmount() { for (const slot of slots) { slot?.cleanup?.(); if (slot) slot.cleanup = undefined; } },
  };
}
function fixture() {
  const previous = { create: URL.createObjectURL, revoke: URL.revokeObjectURL, fetch: globalThis.fetch };
  const state = { current: { state: 'active', generationId: 'published-set', recipe: { sourceIds: [11, 12] }, variants: [] },
    listeners: new Set(), sourceSessions: [], sourcePrepares: [], generations: [], created: [], revoked: [],
    reads: [],
    presentation(id, signal) { this.reads.push(['presentation', id, signal]); return this.current; },
    drafts(id, signal) { this.reads.push(['sets', id, signal]); return this.sets ?? []; },
    generate(input) { return new Promise(resolve => this.generations.push({ input, resolve })); },
    result(index) { const input = this.generations[index].input; return { recipe: { sourceIds: input.sources.map(source => source.id) },
      variants: [{ name: 'w1200', width: 1200, height: 600, mimeType: 'image/webp', byteLength: 4, blob: new Blob(['set' + index]) }] }; },
    restore() { URL.createObjectURL = previous.create; URL.revokeObjectURL = previous.revoke; globalThis.fetch = previous.fetch; delete globalThis.__editorPreviewState; delete globalThis.__editorPreviewHooks; },
  };
  URL.createObjectURL = blob => { const url = 'blob:preview-' + state.created.length; state.created.push({ blob, url }); return url; };
  URL.revokeObjectURL = url => state.revoked.push(url);
  globalThis.fetch = () => { throw Error('No network is allowed in preview tests'); };
  globalThis.__editorPreviewState = state;
  return state;
}

test('editor reads presentation and saved sets concurrently only when image tools are available', async () => {
  const state = fixture(), props = { ownerId: 90, kind: 'timeline-composite', candidates: [] };
  let ui = host(props);
  try {
    state.available = false;
    ui.flush(); await tick();
    assert.deepEqual(state.reads, []);
    ui.unmount();
    state.available = true;
    const presentation = state.presentation;
    let release;
    state.presentation = (...args) => new Promise(resolve => { release = () => resolve(presentation.call(state, ...args)); });
    ui = host(props);
    ui.flush(); await tick();
    assert.deepEqual(state.reads.map(([name, id]) => [name, id]), [['sets', 90]], 'Saved drafts do not wait for the recipe');
    assert.equal(byType(ui.flush(), 'TimelineCover'), undefined);
    release(); await tick();
    assert.equal(byType(ui.flush(), 'TimelineCover').props.image, state.current);
    assert.equal(state.reads[0][2], state.reads[1][2]);
    ui.unmount(); assert.equal(state.reads[0][2].aborted, true);
  } finally { ui.unmount(); state.restore(); }
});

for (const action of ['Publish', 'Use original presentation']) test(`${action} passes the saved owner to the parent without refreshing the outgoing session`, async () => {
  const state = fixture(), owner = { Id: 90, revision: 'saved' }, events = [];
  state.publication = { async publish() { return owner; } };
  state.restoreOriginal = async () => owner;
  state.invalidate = () => { events.push('invalidate'); for (const listener of state.listeners) listener(); };
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: [], onSaved: value => events.push(value) });
  try {
    ui.flush(); await tick();
    if (action === 'Publish') {
      button(ui.flush(), 'Generate preview').props.onClick(); await tick();
      state.generations[0].resolve(state.result(0)); await tick();
    }
    button(ui.flush(), action).props.onClick(); await tick();
    assert.deepEqual(events, [owner, 'invalidate']);
    assert.deepEqual(state.reads.map(([name]) => name), ['presentation', 'sets']);
  } finally { ui.unmount(); state.restore(); }
});

test('only an owned draft offers resume and the saved order and seed are restored before explicit confirmation', async () => {
  const state = fixture(), generationId = crypto.randomUUID();
  state.sets = [{ setId: 17, generationId, state: 'draft', deletable: true, ownDraft: true },
    { setId: 18, generationId: crypto.randomUUID(), state: 'draft', deletable: true }];
  const calls = [];
  state.resume = async (...args) => {
    calls.push(args);
    return { manifest: { sourceIds: [12, 11], recipe: { seed: 0 } }, uploaded: [{ name: 'w400' }] };
  };
  state.publication = { resumed: true, async publish() { assert.fail('Restoring a preview must not publish'); } };
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: [], onSaved: () => assert.fail() });
  try {
    ui.flush(); await tick();
    const tree = ui.flush();
    assert.equal(calls.length, 0);
    assert.equal(find(tree, n => n.props?.children === 'Delete unused copies'), undefined);
    assert.equal(find(tree, n => n.props?.key === 18), undefined);
    button(tree, 'Resume saved cover').props.onClick(); await tick();
    assert.deepEqual(calls[0].slice(0, 3), [90, 17, generationId]);
    assert.deepEqual(state.sourcePrepares[0].ids, [12, 11]);
    assert.equal(state.generations[0].input.seed, 0);
    state.generations[0].resolve(state.result(0)); await tick();
    button(ui.flush(), 'Continue publication');
  } finally { ui.unmount(); state.restore(); }
});

test('manual selection and random preview retain twelve posters with a bounded thirteenth', async () => {
  const state = fixture(); state.current = { state: 'legacy' };
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: Array.from({ length: 13 }, (_, index) => ({ id: index + 1, title: 'Poster ' + (index + 1), url: '/original/' + (index + 1) })), onSaved: () => { throw Error('Count test must not publish'); } });
  const boxes = tree => find(tree, node => node.props?.className === 'image-editor-candidates').props.children.map(label => find(label, node => node.type === 'input'));
  try {
    ui.flush(); await tick(); let tree = ui.flush();
    for (let index = 0; index < 10; index++) { const box = boxes(tree)[index]; assert.equal(box.props.disabled, false); box.props.onChange(); tree = ui.flush(); }
    button(tree, 'Next').props.onClick(); tree = ui.flush();
    for (let index = 0; index < 2; index++) { boxes(tree)[index].props.onChange(); tree = ui.flush(); }
    assert.equal(boxes(tree)[2].props.checked, false); assert.equal(boxes(tree)[2].props.disabled, true, 'only the thirteenth selection is blocked');
    assert.equal(boxes(tree)[0].props.disabled, false, 'selected posters remain removable at the maximum');
    button(tree, 'Generate preview').props.onClick(); await tick();
    assert.deepEqual(state.generations[0].input.sources.map(source => source.id), Array.from({ length: 12 }, (_, index) => index + 1));
    state.generations[0].resolve(state.result(0)); await tick(); tree = ui.flush();
    assert.equal(byType(preview(tree), 'PosterFan').props.count, 12);
    button(tree, 'Random selection').props.onClick(); await tick();
    const randomIds = state.generations[1].input.sources.map(source => source.id);
    assert.equal(randomIds.length, 12); assert.equal(new Set(randomIds).size, 12);
    assert.ok(randomIds.every(id => id >= 1 && id <= 13));
    state.generations[1].resolve(state.result(1)); await tick();
    assert.equal(byType(preview(ui.flush()), 'PosterFan').props.count, 12);
  } finally { ui.unmount(); state.restore(); }
});

test('preview progress can be cancelled and a late raster cannot replace the next preparation', async () => {
  const state = fixture();
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: [{ id: 11, title: 'Poster', url: '/original/11' }], onSaved: () => { throw Error('Preview must not publish'); } });
  try {
    ui.flush(); await tick(); button(ui.flush(), 'Generate preview').props.onClick(); await tick();
    const old = state.generations[0]; old.input.onProgress('Loading selected images (0/1)…');
    let tree = ui.flush(); assert.match(find(tree, node => node.props?.role === 'status').props.children, /Loading selected images/);
    const cancel = find(tree, node => node.type === 'button' && node.props.children === 'Cancel preview'); assert.ok(cancel);
    cancel.props.onClick(); tree = ui.flush(); assert.equal(old.input.signal.aborted, true);
    assert.equal(state.sourceSessions[0].disposed, true); assert.equal(state.sourceSessions.length, 2, 'Hard cancel replaces the private byte cache even if encoding had already started.');
    assert.equal(button(tree, 'Generate preview').props.disabled, false);
    old.resolve(state.result(0)); await tick(); tree = ui.flush(); assert.equal(byType(preview(tree), 'PosterFan'), undefined);
    button(tree, 'Generate preview').props.onClick(); await tick(); state.generations[1].resolve(state.result(1)); await tick();
    assert.equal(byType(preview(ui.flush()), 'PosterFan').props.count, state.generations[1].input.sources.length);
  } finally { ui.unmount(); state.restore(); }
});

test('pending notPrepared recovery keeps selection locked until explicit stopped recovery is terminal', async () => {
  const state = fixture(), calls = [];
  const rawButton = (tree, label) => find(tree, node => node.type === 'button' && node.props.children === label);
  state.recoveryReply = { notPrepared: true, pending: true, repositoryWrites: 0 };
  state.publication = { hasStartedMutation: true, recovery: { operationId: crypto.randomUUID(), stoppedRequestId: crypto.randomUUID() }, async publish() { throw Error('Unconfirmed publication'); }, async recover(_signal, stopped, abandon) { calls.push({ stopped, abandon }); return state.recoveryReply; } };
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: [11, 12].map(id => ({ id, title: 'Poster ' + id, url: '/original/' + id })), onSaved: () => { throw Error('Recovery must not publish'); } });
  try {
    ui.flush(); await tick(); let tree = ui.flush();
    button(tree, 'Generate preview').props.onClick(); await tick(); state.generations[0].resolve(state.result(0)); await tick();
    button(ui.flush(), 'Publish').props.onClick(); await tick(); tree = ui.flush();
    assert.equal(rawButton(tree, 'Retry publication').props.disabled, false);
    assert.equal(rawButton(tree, 'Random selection').props.disabled, true);
    button(tree, 'Check saved outcome').props.onClick(); await tick(); tree = ui.flush();
    assert.equal(rawButton(tree, 'Start a new preview'), undefined);
    assert.equal(rawButton(tree, 'Generate preview').props.disabled, true);
    assert.equal(rawButton(tree, 'Close failed attempt').props.disabled, true);
    assert.deepEqual(calls, [{ stopped: false, abandon: false }]);
    const recovery = find(tree, node => node.props?.className === 'image-editor-recovery');
    find(recovery, node => node.type === 'input').props.onChange({ target: { checked: true } });
    state.recoveryReply = { notPrepared: true, pending: false, repositoryWrites: 0 };
    button(ui.flush(), 'Check saved outcome').props.onClick(); await tick(); tree = ui.flush();
    assert.deepEqual(calls[1], { stopped: true, abandon: false });
    button(tree, 'Start a new preview').props.onClick(); tree = ui.flush();
    assert.equal(button(tree, 'Generate preview').props.disabled, false);
  } finally { ui.unmount(); state.restore(); }
});

test('a conflicting write blocks publication without falsely locking selection or offering current-job recovery', async () => {
  const state = fixture(), rawButton = (tree, label) => find(tree, node => node.type === 'button' && node.props.children === label);
  state.publication = { hasStartedMutation: true, blockedBeforeWrite: true, recovery: undefined, async publish() { throw Error('A previous application write must be recovered by its original caller.'); }, async recover() { throw Error('A blocked current job must not be recovered as the older operation.'); } };
  const ui = host({ ownerId: 90, kind: 'timeline-composite', candidates: [11, 12, 13].map(id => ({ id, title: 'Poster ' + id, url: '/original/' + id })), onSaved: () => { throw Error('The blocked step must not publish'); } });
  try {
    ui.flush(); await tick(); let tree = ui.flush();
    button(tree, 'Generate preview').props.onClick(); await tick(); state.generations[0].resolve(state.result(0)); await tick();
    button(ui.flush(), 'Publish').props.onClick(); await tick(); tree = ui.flush();
    assert.equal(rawButton(tree, 'Retry publication'), undefined);
    assert.equal(rawButton(tree, 'Check saved outcome'), undefined);
    assert.equal(rawButton(tree, 'Close failed attempt'), undefined);
    assert.equal(rawButton(tree, 'Publish').props.disabled, true, 'The failed generation must be discarded before a fresh publication.');
    assert.equal(button(tree, 'Generate preview').props.disabled, false);
    assert.equal(button(tree, 'Random selection').props.disabled, false);
    const message = find(tree, node => node.props?.role === 'alert').props.children;
    assert.match(message, /unfinished publication|content change/); assert.match(message, /step was blocked before writing/); assert.match(message, /resolving your saved attempt or the current content change/);
    assert.doesNotMatch(message, /Selection stays locked|Retry publication checks/);
    find(tree, node => node.type === 'PendingImageRecovery').props.onResolved(); tree = ui.flush();
    assert.equal(find(tree, node => node.props?.role === 'alert'), undefined, 'Recovering the older operation clears its stale editor error.');
    const candidate = find(tree, node => node.type === 'input' && node.props.type === 'checkbox' && !node.props.checked);
    assert.equal(candidate.props.disabled, false); candidate.props.onChange(); tree = ui.flush();
    button(tree, 'Generate preview').props.onClick(); await tick();
    assert.deepEqual(state.generations[1].input.sources.map(source => source.id), [11, 12, 13]);
  } finally { ui.unmount(); state.restore(); }
});

for (const kind of ['timeline-composite', 'media-sizes']) test(`${kind}: new generated sets mask the previous preview before effects and release its Blob`, async () => {
  const state = fixture(), media = kind === 'media-sizes', generatedType = media ? 'img' : 'PosterFan', publishedType = media ? 'LazyImage' : 'TimelineCover';
  const ui = host({ ownerId: 90, kind, candidates: [11, 12, 13].map(id => ({ id, title: 'Poster ' + id, url: '/original/' + id })), onSaved: () => { throw Error('Preview must not publish'); } });
  try {
    ui.flush(); await tick(); let tree = ui.flush();
    assert.equal(byType(preview(tree), publishedType).props.image, state.current);
    assert.equal(byType(preview(tree), media ? 'TimelineCover' : 'LazyImage'), undefined);
    button(tree, media ? 'Prepare sizes' : 'Generate preview').props.onClick(); await tick();
    assert.equal(state.sourcePrepares.length, 1);
    assert.deepEqual(state.sourcePrepares[0].ids, media ? [11] : [11, 12], 'Prepare passes the complete selection to one fresh source metadata request.');
    const first = state.result(0); state.generations[0].resolve(first); await tick(); tree = ui.flush();
    const firstPreview = byType(preview(tree), generatedType), firstUrl = state.created[0].url;
    assert.equal(firstPreview.props[media ? 'src' : 'source'], firstUrl);
    if (!media) assert.equal(firstPreview.props.count, 2);
    if (!media) find(tree, node => node.type === 'input' && node.props.type === 'checkbox' && !node.props.checked).props.onChange();
    button(ui.render(), media ? 'Prepare sizes' : 'Generate preview').props.onClick();
    assert.equal(byType(preview(ui.render()), generatedType), undefined, 'starting a replacement masks the old URL synchronously');
    await tick(); const second = state.result(1); state.generations[1].resolve(second); await tick();
    tree = ui.render();
    assert.equal(byType(preview(tree), generatedType), undefined, 'a new generated object must not inherit the previous set URL before passive effects');
    assert.ok(byType(preview(tree), publishedType)); assert.deepEqual(state.revoked, []);
    tree = ui.flush();
    const nextPreview = byType(preview(tree), generatedType);
    assert.equal(nextPreview.props[media ? 'src' : 'source'], state.created[1].url);
    if (!media) assert.equal(nextPreview.props.count, 3);
    assert.equal(state.created[0].blob, first.variants[0].blob); assert.equal(state.created[1].blob, second.variants[0].blob);
    assert.deepEqual(state.revoked, [firstUrl]);
    ui.unmount(); assert.deepEqual(state.revoked, state.created.map(item => item.url)); assert.equal(state.listeners.size, 0);
    assert(state.sourceSessions.every(session => session.disposed), 'Unmount releases the private original-byte session.');
  } finally { ui.unmount(); state.restore(); }
});
