import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from '../client/node_modules/typescript/lib/typescript.js';

// Execute real pages, readers and permission hooks. Only React's lifecycle,
// leaf widgets, routing and asynchronous I/O are supplied by this small host.
const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
function compile(path, imports) {
  const source = fs.readFileSync(new URL('../client/' + path, import.meta.url), 'utf8');
  let output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  for (const [name, target] of Object.entries(imports)) {
    output = output.replaceAll("import '" + name + "';", "import '" + target + "';").replaceAll(`from '${name}'`, `from '${target}'`).replaceAll(`from "${name}"`, `from '${target}'`);
  }
  return moduleUrl(output);
}
const react = moduleUrl(`
export const useState=(value)=>globalThis.__libraryNavigationHooks.state(value);
export const useRef=(value)=>globalThis.__libraryNavigationHooks.ref(value);
export const useMemo=(fn,deps)=>globalThis.__libraryNavigationHooks.memo(fn,deps);
export const useCallback=(fn,deps)=>useMemo(()=>fn,deps);
export const useEffect=(fn,deps)=>globalThis.__libraryNavigationHooks.effect(fn,deps);
export const lazy=()=>()=>{throw Error('The visitor page mounted a lazy editor');};
export const Suspense='Suspense';
export default {};
`);
const jsx = moduleUrl(`
export const Fragment='Fragment';
export const jsx=(type,props,key)=>({type,props:{...props,key}});
export const jsxs=jsx;
`);
const widget = name => moduleUrl(`export const ${name}='${name}';`);
const config = moduleUrl(`export const repositoryUrl='https://repository.fixture.invalid';
export const siteConfig={timelineList:{allViewPageSize:2,enableAbcPagination:true,enableAllView:true},headerOverlayOpacity:0.4};`);
const paths = moduleUrl("export const projectRoot='',timelinesPath='/Timelines',mediaLibraryPath='/MediaLibrary';");
const types = compile('contentTypes.ts', {});
const auth = moduleUrl('export const useSharedAuth=()=>globalThis.__libraryNavigationFixture.auth;');
const router = moduleUrl(`export const Link='Link';
export const useNavigate=()=>target=>{globalThis.__libraryNavigationFixture.navigation=target;};
export const useLocation=()=>({state:globalThis.__libraryNavigationFixture.locationState});
export const useParams=()=>({id:globalThis.__libraryNavigationFixture.name});
export const useSearchParams=()=>{const state=globalThis.__libraryNavigationFixture;return [state.searchParams,value=>{state.searchParams=value;}];};`);
const checked = moduleUrl(`
export const subscribePermissions=listener=>{const state=globalThis.__libraryNavigationFixture;state.listeners.add(listener);return ()=>state.listeners.delete(listener);};
export const inspectDisplayOperations=(operations,options)=>globalThis.__libraryNavigationFixture.inspectDisplayOperations(operations,options);
export const invalidatePermissions=()=>globalThis.__libraryNavigationFixture.invalidate();
export const canOperations=()=>{throw Error('UI display must not invoke the fresh write guard');};
export const captureOperationContext=()=>{const state=globalThis.__libraryNavigationFixture,epoch=state.epoch;return ()=>{if(epoch!==state.epoch)throw Error('identity or permissions changed');};};
export const reader={loadCollection:options=>globalThis.__libraryNavigationFixture.loadCollection(options)};
export const assertOperations=()=>{globalThis.__libraryNavigationFixture.editorCalls++;throw Error('Unexpected write guard');};
export const repository={load:assertOperations,loadCollection:assertOperations};
`);
const permissionUrl = compile('hooks/usePermissions.ts', {
  react, '../context/useSharedAuth': auth, '../configuration': config, '../services/sensenet': checked,
});
const { usePermissionState, usePermissions } = await import(permissionUrl);
const unavailableUrl = compile('components/PermissionUnavailable.tsx', {
  'react/jsx-runtime': jsx, '../services/sensenet': checked,
});
const { PermissionContent } = await import(compile('components/PermissionContent.tsx', {
  'react/jsx-runtime': jsx, '../hooks/usePermissions': permissionUrl, './PermissionUnavailable': unavailableUrl,
}));
const services = {
  '../configuration': config, '../projectPaths': paths, '../contentTypes': types, './displayRepository': checked,
  // This gateway is intentionally unavailable to public reads.
  './nativeApi': moduleUrl(`
    export const nativeSnapshot = () => { globalThis.__libraryNavigationFixture.gatewayCalls++; throw Error('Unexpected snapshot'); };
    export const nativeSnapshots = nativeSnapshot, nativeCardSnapshots = nativeSnapshot;
  `),
};
const cardReader = compile('services/cardReader.ts', services);
const media = compile('services/mediaReader.ts', {
  ...services, './cardReader': cardReader, './contentValues': compile('services/contentValues.ts', {}),
  '../domain/content.mjs': moduleUrl(fs.readFileSync(new URL('../client/domain/content.mjs', import.meta.url), 'utf8')),
});
const timelines = compile('services/timelineReader.ts', { ...services, './cardReader': cardReader, './mediaReader': media });
const common = {
  '../hooks/useCatalogFilter': compile('hooks/useCatalogFilter.ts', { react, 'react-router-dom': router }),
  '../components/Catalog': compile('components/Catalog.tsx', {
    'react/jsx-runtime': jsx, './CollectionPlaceholder': widget('CollectionPlaceholder'),
  }),
  '../hooks/useListReturn': compile('hooks/useListReturn.ts', { react }),
  '../context/EditorMode': moduleUrl('export const useEditorMode=()=>false;'),
  react, 'react/jsx-runtime': jsx, 'react-router-dom': router,
  '../routeSegment.mjs': moduleUrl(fs.readFileSync(new URL('../client/routeSegment.mjs', import.meta.url), 'utf8')),
  '../hooks/usePermissions': permissionUrl, '../services/displayRepository': checked,
  '../configuration': config, '../projectPaths': paths, '../contentTypes': types,
  '../components/CollectionPlaceholder': widget('CollectionPlaceholder'),
  '../components/PermissionUnavailable': unavailableUrl,
  '../components/LazyImage': widget('LazyImage'),
  '../components/TimelineCover': widget('TimelineCover'),
};
const { default: MediaLibraryPage } = await import(compile('pages/MediaLibraryPage.tsx', {
  ...common, '../services/mediaReader': media,
}));
const { MediaItemViewPage } = await import(compile('pages/MediaItemViewPage.tsx', {
  ...common, '../services/mediaReader': media,
}));
const { TimelineListPage } = await import(compile('pages/TimelineListPage.tsx', {
  ...common, dompurify: moduleUrl('export default {sanitize:value=>({textContent:value})};'),
  '../context/useSharedAuth': auth, '../services/timelineReader': timelines,
  '../components/MediaCoverMontage': widget('MediaCoverMontage'),
}));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const state = {
    auth: { isAuthenticated: true, isLoading: false, accessToken: 'owner-one', user: { sub: 'owner-one' } },
    editorCalls: 0, gatewayCalls: 0, montages: [],
    epoch: 0, listeners: new Set(), permissions: [], requests: [], searchParams: new URLSearchParams('filter=a'),
    inspectDisplayOperations(operations, options) {
      if (operations.some(operation => operation.action !== 'read')) { this.editorCalls++; return Promise.resolve('denied'); }
      const pending = deferred();
      this.permissions.push({ operations, options, ...pending, resolve: value => pending.resolve(typeof value === 'boolean' ? value ? 'allowed' : 'denied' : value) });
      return pending.promise;
    },
    loadCollection({ path, oDataOptions, requestInit }) {
      const { select, expand, query } = oDataOptions;
      const response = (results, count = results.length) => ({ d: { results, __count: count } });
      if (select.some(field => /Actions|revision|CreatedBy/i.test(field)) || expand?.includes('Actions')) {
        this.editorCalls++;
        throw Error('Unexpected editor data');
      }
      if (!select.includes('DisplayName') && !expand?.includes('MediaItem') && !query.startsWith('+TypeIs:TimelineEntry ')) {
        assert.match(query, /TypeIs:File/);
        return Promise.resolve(response([]));
      }
      const pending = deferred();
      const bucket = expand?.includes('MediaItem') ? this.montages : this.requests;
      bucket.push({ path, oDataOptions, signal: requestInit.signal, ...pending, resolve: (rows, count) => pending.resolve(response(rows, count)) });
      return pending.promise;
    },
    invalidate() { this.epoch++; for (const listener of this.listeners) listener(); },
  };
  globalThis.__libraryNavigationFixture = state;
  globalThis.window = { addEventListener() {}, removeEventListener() {}, setInterval() { return 1; }, clearInterval() {} };
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  return state;
}

function host(Component) {
  const slots = []; let cursor = 0, dirty = true, tree;
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]));
  const effects = [];
  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type(node.props));
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  };
  const hooks = {
    state(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, update => {
        const value = typeof update === 'function' ? update(slots[index].value) : update;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    ref(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    memo(fn, deps) {
      const index = cursor++;
      if (!slots[index] || changed(slots[index].deps, deps)) slots[index] = { value: fn(), deps };
      return slots[index].value;
    },
    effect(fn, deps) {
      const index = cursor++;
      if (!slots[index] || changed(slots[index].deps, deps)) {
        const cleanup = slots[index]?.cleanup;
        slots[index] = { deps, cleanup };
        effects.push(() => { cleanup?.(); slots[index].cleanup = fn(); });
      }
    },
  };
  const ui = {
    // A render without passive effects checks that private rows are masked
    // immediately when identity/permission state changes.
    render() { cursor = 0; globalThis.__libraryNavigationHooks = hooks; tree = expand(Component()); return tree; },
    flush() {
      for (let pass = 0; pass < 30; pass++) {
        dirty = false; ui.render();
        while (effects.length) effects.shift()();
        if (!dirty) return tree;
      }
      throw Error('hook host failed to settle');
    },
    unmount() { for (const slot of slots) slot?.cleanup?.(); },
  };
  return ui;
}
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : !node ? '' : Array.isArray(node) ? node.map(text).join('') : text(node.props?.children);
function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (!Array.isArray(tree) && predicate(tree)) return tree;
  for (const child of Array.isArray(tree) ? tree : [tree.props?.children]) {
    const result = find(child, predicate); if (result) return result;
  }
}
function button(tree, label) {
  const result = find(tree, node => node.type === 'button' && text(node).trim() === label);
  assert.ok(result, `missing ${label} button`); return result;
}
const settle = async ui => { await new Promise(resolve => setImmediate(resolve)); return ui.flush(); };
async function allowRead(state, ui) {
  assert.ok(state.permissions.length, 'the real permission hook must request read access');
  state.permissions.at(-1).resolve(true); return settle(ui);
}
function assertChrome(tree, kind) {
  assert.equal(text(find(tree, node => node.type === 'h1')), kind === 'media' ? 'Media Library' : 'Timeline Library');
  assert.ok(find(tree, node => node.type === 'input' && node.props.type === 'search'));
  const picker = find(tree, node => node.type === 'select' && node.props['aria-label'] === 'First letter');
  assert.ok(picker);
  assert.match(text(picker), /Starts with BStarts with C/);
}
function chooseLetter(tree, value) {
  const picker = find(tree, node => node.type === 'select' && node.props['aria-label'] === 'First letter');
  picker.props.onChange({ target: { value } });
}
let nextId = 0;
function item(kind, title) {
  const name = title.toLowerCase();
  const base = { Id: ++nextId, Name: name, DisplayName: title, CreationDate: '2026-01-01', Description: '' };
  return kind === 'media'
    ? { ...base, Path: '/MediaLibrary/' + name, Type: 'MediaItem', MediaType: ['movie'] }
    : { ...base, Path: '/Timelines/' + name, Type: 'Timeline', IsVisible: true, CoverImageUrl: 'fixture.jpg' };
}
function assertReadOnly(state) {
  assert.equal(state.permissions.length, 0, 'no permission lookup before or after displaying a card');
  assert.equal(state.editorCalls, 0, 'no editor checks, guarded reads or editor fields');
  assert.equal(state.gatewayCalls, 0, 'no native snapshots');
}
const pages = [['media', MediaLibraryPage], ['timeline', TimelineListPage]];

test('media: search the full catalog, retain the CMS title and clear to all letters', async () => {
  const state = fixture(), ui = host(MediaLibraryPage);
  state.searchParams = new URLSearchParams('keep=1');
  try {
    let tree = ui.flush();
    const picker = tree => find(tree, node => node.type === 'select' && node.props['aria-label'] === 'First letter');
    assert.equal(picker(tree).props.value, '');
    find(tree, node => node.type === 'input').props.onChange({ target: { value: '  Western  ' } });
    tree = ui.flush();
    assert.equal(state.requests.length, 1);
    find(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    tree = ui.flush();
    assert.equal(state.searchParams.toString(), 'keep=1&q=Western');
    assert.equal(picker(tree).props.value, 'search');
    state.requests[1].resolve([{ ...item('media', 'Western archive'), Title: ':Western Brothers (1990)', Year: 1990, MediaType: ['TVSeason'] }]);
    tree = await settle(ui);
    assert.equal(text(find(tree, node => node.type === 'h2')), ':Western Brothers (1990)');
    assert.equal(text(find(tree, node => node.props?.className === 'tt-meta')), 'TV Season');
    assert.equal(text(find(tree, node => node.props?.className === 'tt-monogram')), 'WB');
    chooseLetter(tree, '');
    ui.flush();
    assert.equal(state.searchParams.toString(), 'keep=1&filter=all');
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('timeline: title search replaces the letter, pages across the library and returns from history', async () => {
  const state = fixture(), ui = host(TimelineListPage);
  state.auth = { isAuthenticated: false, isLoading: false, accessToken: '', user: null };
  const search = tree => find(tree, node => node.type === 'input' && node.props.type === 'search');
  try {
    let tree = ui.flush();
    search(tree).props.onChange({ target: { value: '  RiNG  ' } });
    tree = ui.flush();
    assert.equal(state.requests.length, 1, 'typing does not fetch results');
    find(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    ui.flush();
    assert.equal(state.requests[0].signal.aborted, true);
    const saved = state.searchParams.toString();
    assert.equal(saved, 'q=RiNG');
    const first = state.requests[1];
    assert.match(first.oDataOptions.query, /\+IsVisible:true \+DisplayName:"\*ring\*"/);
    assert.doesNotMatch(first.oDataOptions.query, /DisplayName:"a\*"|Description:/);
    first.resolve([item('timeline', 'Boring'), item('timeline', 'Spring')]);
    tree = await settle(ui);
    assert.deepEqual(find(tree, node => node.type === 'Link').props.state, { q: 'RiNG', filter: 'all' });
    const pending = button(tree, 'Load More Timelines').props.onClick();
    const next = state.requests[2];
    assert.match(next.oDataOptions.query, /DisplayName:"\*ring\*"/);
    assert.equal(next.oDataOptions.skip, 2);
    next.resolve([item('timeline', 'The Ring')]);
    await pending;
    tree = ui.flush();
    assert.match(text(tree), /Boring.*Spring.*The Ring/s);
    chooseLetter(tree, 'c');
    tree = ui.flush();
    assert.equal(state.searchParams.toString(), 'filter=c');
    assert.equal(search(tree).props.value, '');
    state.requests[3].resolve([item('timeline', 'Cinema')]);
    tree = await settle(ui);
    assert.deepEqual(find(tree, node => node.type === 'Link').props.state, { q: '', filter: 'c' });
    state.searchParams = new URLSearchParams(saved);
    tree = ui.flush();
    assert.equal(search(tree).props.value, 'RiNG');
    assert.equal(state.requests[4].oDataOptions.query, first.oDataOptions.query);
    state.requests[4].resolve([]);
    tree = await settle(ui);
    assert.match(text(tree), /Try a different search/);
    button(tree, 'Clear').props.onClick();
    ui.flush();
    assert.equal(state.searchParams.toString(), 'filter=all');
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('timeline: literal title phrases can match beyond the first hundred candidates without adding query operators', async () => {
  const state = fixture(), ui = host(TimelineListPage);
  const term = 'Fény? * " +Hidden:1';
  state.searchParams = new URLSearchParams({ q: term, filter: 'z' });
  try {
    ui.flush();
    const candidates = Array.from({ length: 100 }, (_, i) => item('timeline', 'Hidden ' + i));
    const match = item('timeline', 'A ' + term.toLowerCase() + ' story');
    const initial = state.requests[0];
    assert.match(initial.oDataOptions.query, /DisplayName:"\*hidden\*"/);
    assert.doesNotMatch(initial.oDataOptions.query, /Hidden:1|DisplayName:"z\*"/);
    initial.resolve(candidates, 101);
    await settle(ui);
    const page = state.requests[1];
    assert.equal(page.oDataOptions.skip, 0);
    assert.ok(!page.oDataOptions.select.includes('Description'));
    page.resolve(candidates, 101);
    await settle(ui);
    assert.equal(state.requests[2].oDataOptions.skip, 100);
    state.requests[2].resolve([match], 101);
    await settle(ui);
    assert.ok(state.requests[3].oDataOptions.query.includes('+Id:(' + match.Id + ')'));
    state.requests[3].resolve([match]);
    const tree = await settle(ui);
    assert.ok(text(tree).includes(match.DisplayName));
    assert.doesNotMatch(text(tree), /Hidden 0/);
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('default route gates show pending access, an actionable outage and a separate real denial', async () => {
  const state = fixture();
  const ui = host(() => PermissionContent({ operations: [{ target: '/MediaLibrary', action: 'read' }], children: 'Protected editor' }));
  try {
    assert.match(text(ui.flush()), /Checking access/);
    state.permissions[0].reject(new Error('Repository is unavailable'));
    let tree = await settle(ui);
    assert.match(text(tree), /Unable to check access/);
    assert.doesNotMatch(text(tree), /Protected editor|current permissions|Checking access/);
    assert.equal(find(tree, node => node.props?.role === 'alert')?.type, 'div');
    button(tree, 'Try Again').props.onClick();
    assert.match(text(ui.flush()), /Checking access/);
    state.permissions.at(-1).resolve(false); tree = await settle(ui);
    assert.match(text(tree), /current permissions/);
    assert.equal(find(tree, node => node.type === 'button' && text(node) === 'Try Again'), undefined);
  } finally { ui.unmount(); }
});

test('per-card permission gates keep explicit null fallbacks hidden during an outage', async () => {
  const state = fixture();
  const ui = host(() => PermissionContent({ operations: [{ target: '/MediaLibrary', action: 'read' }], children: 'Private card', fallback: null }));
  try {
    assert.equal(text(ui.flush()), '');
    state.permissions[0].reject(new Error('Repository is unavailable'));
    assert.equal(text(await settle(ui)), '');
    assert.equal(state.permissions.length, 1);
  } finally { ui.unmount(); }
});

test('permission tri-state stays checking while pending and never reuses an earlier identity result', async () => {
  const state = fixture();
  const ui = host(() => ({ props: { children: usePermissionState([{ target: '/MediaLibrary', action: 'read' }]) } }));
  try {
    assert.equal(text(ui.render()), 'checking');
    assert.equal(text(ui.flush()), 'checking', 'an unresolved access check is not a denial');
    await allowRead(state, ui); assert.equal(text(ui.render()), 'allowed');
    state.auth = { ...state.auth, accessToken: 'owner-two', user: { sub: 'owner-two' } };
    state.invalidate();
    assert.equal(text(ui.render()), 'checking'); ui.flush();
    state.permissions.at(-1).resolve(false); await settle(ui);
    assert.equal(text(ui.render()), 'denied');
  } finally { ui.unmount(); }
});

test('the boolean permission wrapper stays fail-closed until a successful check', async () => {
  const state = fixture(), ui = host(() => ({ props: { children: String(usePermissions([{ target: '/MediaLibrary', action: 'read' }])) } }));
  try {
    assert.equal(text(ui.flush()), 'false');
    await allowRead(state, ui); assert.equal(text(ui.render()), 'true');
    state.invalidate(); assert.equal(text(ui.render()), 'false');
  } finally { ui.unmount(); }
});

test('a late allowed permission response cannot authorize the next identity', async () => {
  const state = fixture();
  const ui = host(() => ({ props: { children: usePermissionState([{ target: '/MediaLibrary', action: 'read' }]) } }));
  try {
    ui.flush(); const earlierIdentity = state.permissions[0];
    state.auth = { ...state.auth, accessToken: 'next-user', user: { sub: 'next-user' } };
    state.invalidate(); assert.equal(text(ui.flush()), 'checking');
    assert.equal(state.permissions.length, 2);
    state.permissions[1].resolve(false); await settle(ui);
    assert.equal(text(ui.render()), 'denied');
    earlierIdentity.resolve(true); await settle(ui);
    assert.equal(text(ui.render()), 'denied');
  } finally { ui.unmount(); }
});

test('20 permission consumers make no idle/focus/visibility refresh and still honor explicit invalidation', async () => {
  function lifecycleFixture() {
    const state = fixture(), intervals = new Map(), windowEvents = new Map(), documentEvents = new Map();
    const added = { interval: 0, focus: 0, visibilitychange: 0 };
    const add = (events, type, listener) => { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(listener); added[type]++; };
    const remove = (events, type, listener) => events.get(type)?.delete(listener);
    globalThis.window = {
      addEventListener: (type, listener) => add(windowEvents, type, listener),
      removeEventListener: (type, listener) => remove(windowEvents, type, listener),
      setInterval: (run, delay) => { const id = ++added.interval; intervals.set(id, { run, delay }); return id; },
      clearInterval: id => intervals.delete(id),
    };
    globalThis.document = { visibilityState: 'visible',
      addEventListener: (type, listener) => add(documentEvents, type, listener),
      removeEventListener: (type, listener) => remove(documentEvents, type, listener) };
    const emit = (events, type) => { for (const listener of events.get(type) || []) listener(); };
    const assertResources = count => {
      assert.equal(intervals.size, count); assert.equal(windowEvents.get('focus')?.size || 0, count);
      assert.equal(documentEvents.get('visibilitychange')?.size || 0, count);
    };
    return { state, intervals, added, assertResources, focus: () => emit(windowEvents, 'focus'), visible: () => emit(documentEvents, 'visibilitychange') };
  }
  const session = lifecycleFixture(), mounted = new Set(), originalNow = Date.now;
  try {
    for (let target = 1; target <= 20; target++) {
      const ui = host(() => ({ props: { children: String(usePermissions([{ target, action: 'read' }])) } }));
      mounted.add(ui); ui.flush();
    }
    assert.equal(session.state.permissions.length, 20);
    session.assertResources(0); assert.deepEqual(session.added, { interval: 0, focus: 0, visibilitychange: 0 });
    for (const pending of session.state.permissions) pending.resolve(true);
    for (const ui of mounted) await settle(ui);
    Date.now = () => 86_500_000;
    for (let event = 0; event < 3; event++) {
      session.focus(); session.visible();
      for (const timer of session.intervals.values()) timer.run();
      for (const ui of mounted) await settle(ui);
    }
    assert.equal(session.state.permissions.length, 20, 'a loaded content view is not a live service');
    session.state.invalidate();
    for (const ui of mounted) ui.flush();
    assert.equal(session.state.permissions.length, 40, 'explicit app invalidation still rechecks each mounted consumer');
    assert.deepEqual(session.state.permissions.slice(20).map(call => call.operations[0].target), Array.from({ length: 20 }, (_, index) => index + 1));
    const consumers = [...mounted];
    for (const ui of consumers.slice(0, -1)) { ui.unmount(); mounted.delete(ui); }
    session.assertResources(0); assert.equal(session.state.listeners.size, 1);
    consumers.at(-1).unmount(); mounted.clear();
    session.assertResources(0); assert.equal(session.state.listeners.size, 0);

    const next = lifecycleFixture(), remounted = host(() => ({ props: { children: String(usePermissions([{ target: 99, action: 'read' }])) } }));
    mounted.add(remounted); remounted.flush(); next.assertResources(0);
    assert.deepEqual(next.added, { interval: 0, focus: 0, visibilitychange: 0 });
    next.focus(); assert.equal(next.state.permissions.length, 1, 'the next fixture must not inherit earlier consumers');
    remounted.unmount(); mounted.clear(); next.assertResources(0);
  } finally {
    for (const ui of mounted) ui.unmount();
    Date.now = originalNow;
  }
});

test('media detail resolves a nested book and renders its fields from the name query alone', async () => {
  const state = fixture(), ui = host(MediaItemViewPage);
  state.name = 'a book';
  try {
    ui.flush();
    const request = state.requests[0];
    assert.equal(request.path, '/MediaLibrary');
    assert.match(request.oDataOptions.query, /Name:"a book"/);
    assert.match(request.oDataOptions.query, /TypeIs:BookMediaItem/);
    assert.match(request.oDataOptions.query, /TypeIs:MediaItem/);
    assert.ok(request.oDataOptions.select.includes('Tags'));
    request.resolve([{ ...item('media', 'A book'), Type: 'BookMediaItem', Path: '/MediaLibrary/books/a book',
      MediaType: ['book'], Genre: ['Fantasy'], Description: 'Book description', Tags: 'adventure', Year: 2005,
      ReleaseDate: '2005-07-14', CoverImageUrl: 'https://covers.fixture.invalid/book.jpg',
      ExternalLinks: JSON.stringify({ wiki: 'https://books.fixture.invalid/one', unknown: 12, bad: 'javascript:alert(1)' }) }]);
    const tree = await settle(ui);
    assert.equal(text(find(tree, node => node.type === 'h1')), 'A book');
    assert.match(text(tree), /2005/);
    assert.match(text(tree), /Fantasy/);
    assert.match(text(tree), /Released /);
    assert.match(text(tree), /Book description/);
    assert.match(text(tree), /#adventure/);
    assert.equal(find(tree, node => node.type === 'LazyImage').props.src, 'https://covers.fixture.invalid/book.jpg');
    const source = find(tree, node => node.type === 'a');
    assert.equal(source.props.href, 'https://books.fixture.invalid/one');
    assert.equal(source.props.rel, 'noopener noreferrer');
    assert.equal(find(tree, node => node.type === 'a' && node !== source), undefined);
    assert.equal(state.requests.length, 1);
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('media detail returns to the originating history entry only when one exists', async () => {
  for (const [origin, idx, label] of [
    ['timeline', 1, 'Back to Timeline'], ['combined', 2, 'Back to Combined Timelines'],
    ['library', 3, 'Back to Media Library'], ['timeline', 0], [undefined, 4], ['unknown', 1],
  ]) {
    const state = fixture(), ui = host(MediaItemViewPage);
    state.name = 'a movie';
    state.locationState = origin && { readerOrigin: origin };
    window.history = { state: { idx } };
    try {
      ui.flush();
      state.requests[0].resolve([{ ...item('media', 'A movie'), ExternalLinks: '{"imdb":"tt1234567"}' }]);
      const tree = await settle(ui);
      assert.equal(find(tree, node => node.type === 'a').props.href, 'https://www.imdb.com/title/tt1234567/');
      if (label) {
        button(tree, label).props.onClick();
        assert.equal(state.navigation, -1);
      } else {
        const fallback = find(tree, node => node.type === 'Link');
        assert.equal(fallback.props.to, '/media-library');
        assert.equal(text(fallback), 'Back to Media Library');
      }
      assert.equal(state.requests.length, 1);
      assertReadOnly(state);
    } finally { ui.unmount(); }
  }
});

test('media detail clears the item on permission changes and ignores superseded reads', async () => {
  const state = fixture(), ui = host(MediaItemViewPage);
  const row = item('media', 'A movie');
  state.name = row.Name;
  try {
    ui.flush();
    state.requests[0].resolve([row]);
    assert.match(text(await settle(ui)), /A movie/);
    state.invalidate();
    assert.doesNotMatch(text(ui.flush()), /A movie/);
    state.invalidate();
    ui.flush();
    assert.equal(state.requests[1].signal.aborted, true);
    state.requests[1].resolve([row]);
    state.requests[2].reject(new Error('Unavailable'));
    const tree = await settle(ui);
    assert.match(text(tree), /Media Item Unavailable/);
    assert.doesNotMatch(text(tree), /A movie/);
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('media detail does not reveal missing, ambiguous, wrong-name or out-of-library matches', async () => {
  const row = item('media', 'A card');
  for (const rows of [[], [row, { ...row, Id: ++nextId, Path: '/MediaLibrary/other/a card' }],
    [item('media', 'Wrong card')], [{ ...row, Path: '/Other/a card' }]]) {
    const state = fixture(), ui = host(MediaItemViewPage);
    state.name = row.Name;
    try {
      ui.flush();
      state.requests[0].resolve(rows);
      const tree = await settle(ui);
      assert.match(text(tree), /Media Item Unavailable/);
      assert.equal(find(tree, node => node.type === 'article'), undefined);
      assert.equal(state.requests.length, 1);
      assertReadOnly(state);
    } finally { ui.unmount(); }
  }
});

for (const [kind, Component] of pages) {
  test(`${kind}: a failed CMS request ends the busy state and waits for user action`, async () => {
    const state = fixture(), ui = host(Component), originalError = console.error;
    try {
      ui.flush();
      console.error = () => {};
      state.requests[0].reject(new Error('Content service timed out'));
      let tree = await settle(ui); assertChrome(tree, kind);
      assert.match(text(tree), /Failed to load/);
      assert.doesNotMatch(text(tree), /Checking access|current permissions/);
      assert.equal(find(tree, node => node.props?.['aria-busy'] !== undefined).props['aria-busy'], false);
      assert.equal(find(tree, node => node.type === 'CollectionPlaceholder'), undefined);
      for (let pass = 0; pass < 3; pass++) await settle(ui);
      assert.equal(state.requests.length, 1, 'An outage does not install a retry loop');
      button(tree, 'Try Again').props.onClick(); tree = ui.flush();
      assert.equal(state.requests.length, 2);
      assert.ok(find(tree, node => node.props?.['aria-busy'] === true));
      state.requests[1].resolve([item(kind, 'Recovered card')]); tree = await settle(ui);
      assert.match(text(tree), /Recovered card/);
      assert.doesNotMatch(text(tree), /Failed to load|Checking access/);
      assertReadOnly(state);
    } finally { console.error = originalError; ui.unmount(); }
  });

  test(`${kind}: anonymous navigation starts immediately and displays a link without editor work`, async () => {
    const state = fixture(), ui = host(Component);
    state.auth = { isAuthenticated: false, isLoading: false, accessToken: '', user: null };
    try {
      let tree = ui.flush(); assertChrome(tree, kind);
      assert.doesNotMatch(text(tree), /Checking access/);
      assert.equal(state.requests.length, 1);
      const request = state.requests[0];
      assert.equal(request.path, kind === 'media' ? '/MediaLibrary' : '/Timelines');
      assert.match(request.oDataOptions.query, /Hidden:0/);
      if (kind === 'timeline') assert.match(request.oDataOptions.query, /IsVisible:true/);
      assert.ok(find(tree, node => node.type === 'CollectionPlaceholder'));
      assert.ok(find(tree, node => node.props?.['aria-busy'] === true));
      request.resolve([item(kind, 'A card')]);
      tree = await settle(ui);
      assert.ok(find(tree, node => node.type === 'Link' && node.props.to === (kind === 'media' ? '/media-library/a%20card' : '/timelines/a%20card')));
      assert.equal(state.requests.length, 1);
      assertReadOnly(state);
    } finally { ui.unmount(); }
  });

  test(`${kind}: pagination requests only the next page and appends it to the current cards`, async () => {
    const state = fixture(), ui = host(Component);
    try {
      ui.flush();
      const page = [item(kind, 'A first card'), item(kind, 'A second card')];
      if (kind === 'timeline') for (const card of page) delete card.CoverImageUrl;
      state.requests[0].resolve(page);
      let tree = await settle(ui);
      assert.match(text(tree), /A first card/);
      if (kind === 'timeline') {
        assert.equal(state.montages.length, 1, 'a page of legacy cards uses a single reference query');
        assert.ok(state.montages[0].oDataOptions.query.includes('ParentId:(' + page.map(row => row.Id).join(' ') + ')'));
        assert.equal(state.montages[0].signal, state.requests[0].signal);
      }
      const pending = button(tree, kind === 'media' ? 'Load More' : 'Load More Timelines').props.onClick();
      ui.flush();
      assert.equal(state.requests.length, 2);
      const next = state.requests[1];
      assert.equal(next.oDataOptions.skip, 2);
      assert.equal(next.oDataOptions.top, 2);
      assert.deepEqual(next.oDataOptions.orderby, ['DisplayName', 'Id']);
      next.resolve([item(kind, 'A third card')]);
      await pending;
      tree = await settle(ui);
      assert.match(text(tree), /A first card.*A second card.*A third card/s);
      assert.equal(find(tree, node => node.type === 'button' && /Load More/.test(text(node))), undefined);
      assertReadOnly(state);
    } finally { ui.unmount(); }
  });

  test(`${kind}: cards remain during filtering and late responses cannot replace the latest filter`, async () => {
    const state = fixture(), ui = host(Component);
    try {
      ui.flush();
      state.requests[0].resolve([item(kind, 'Original approved card')]); await settle(ui);
      assert.match(text(ui.render()), /Original approved card/);
      chooseLetter(ui.render(), 'b'); let tree = ui.flush();
      assertChrome(tree, kind); assert.match(text(tree), /Original approved card/);
      assert.ok(find(tree, node => node.props?.['aria-busy'] === true));
      chooseLetter(tree, 'c'); tree = ui.flush();
      assert.match(text(tree), /Original approved card/);
      assert.equal(state.requests.length, 3);
      assert.equal(state.requests[1].signal.aborted, true);
      assert.match(state.requests[1].oDataOptions.query, /DisplayName:"b\*"/);
      assert.match(state.requests[2].oDataOptions.query, /DisplayName:"c\*"/);
      state.requests[2].resolve([item(kind, 'Latest C card')]); await settle(ui);
      state.requests[1].resolve([item(kind, 'Stale B card')]); tree = await settle(ui);
      assertChrome(tree, kind); assert.match(text(tree), /Latest C card/);
      assert.doesNotMatch(text(tree), /Original approved card|Stale B card/);
      assertReadOnly(state);
      assert.equal(find(tree, node => node.props?.['aria-busy'] !== undefined).props['aria-busy'], false);
    } finally { ui.unmount(); }
  });

  test(`${kind}: identity invalidation masks previous cards immediately and discards late results`, async () => {
    const state = fixture(), ui = host(Component);
    try {
      ui.flush();
      state.requests[0].resolve([item(kind, 'Private previous identity')]); await settle(ui);
      assert.match(text(ui.render()), /Private previous identity/);
      chooseLetter(ui.render(), 'b'); ui.flush();
      state.auth = { ...state.auth, accessToken: 'different-user', user: { sub: 'different-user' } };
      state.invalidate();
      let tree = ui.render(); assertChrome(tree, kind);
      assert.doesNotMatch(text(tree), /Private previous identity/);
      ui.flush();
      assert.equal(state.requests[1].signal.aborted, true);
      assert.equal(state.requests.length, 3);
      state.requests[1].resolve([item(kind, 'Late private response')]);
      tree = await settle(ui);
      assert.doesNotMatch(text(tree), /Private previous identity|Late private response/);
      assert.ok(find(tree, node => node.type === 'CollectionPlaceholder'));
      state.requests[2].resolve([]);
      tree = await settle(ui);
      assert.doesNotMatch(text(tree), /Private previous identity|Late private response/);
      assert.equal(find(tree, node => node.props?.['aria-busy'] !== undefined).props['aria-busy'], false);
      state.invalidate(); ui.flush();
      assert.equal(state.requests.length, 4);
      state.requests[3].resolve([item(kind, 'New identity card')]);
      tree = await settle(ui);
      assert.match(text(tree), /New identity card/);
      assertReadOnly(state);
    } finally { ui.unmount(); }
  });

  test(`${kind}: a failed filter keeps previous cards and cannot paginate them with the failed query`, async () => {
    const state = fixture(), ui = host(Component), originalError = console.error;
    try {
      ui.flush();
      state.requests[0].resolve([item(kind, 'Previous card one'), item(kind, 'Previous card two')]); await settle(ui);
      chooseLetter(ui.render(), 'b'); ui.flush();
      console.error = () => {};
      state.requests[1].reject(Error('filter unavailable'));
      const tree = await settle(ui); assertChrome(tree, kind);
      assert.match(text(tree), /Previous card one/);
      assert.match(text(tree), /Failed to load/);
      const more = find(tree, node => node.type === 'button' && /Load More/.test(text(node)));
      if (more) { assert.equal(more.props.disabled, true); await more.props.onClick(); }
      assert.equal(state.requests.length, 2);
      assertReadOnly(state);
    } finally { console.error = originalError; ui.unmount(); }
  });
}

test('media detail requests only listed readable parents on demand and deduplicates occurrences', async () => {
  const state = fixture(), ui = host(MediaItemViewPage);
  const work = item('media', 'A movie'), parent = item('timeline', 'One timeline');
  state.name = work.Name;
  try {
    ui.flush();
    state.requests[0].resolve([work]);
    const tree = await settle(ui);
    assert.equal(state.requests.length, 1);
    button(tree, 'Find timelines with this title').props.onClick();
    ui.flush();
    const request = state.requests[1];
    assert.equal(request.path, '/Timelines');
    assert.ok(request.oDataOptions.query.includes('+MediaItem:' + work.Id));
    request.resolve([{ ParentId: parent.Id }, { ParentId: parent.Id }, { ParentId: 909 }, {}]);
    await settle(ui);
    const parents = state.requests[2];
    assert.ok(parents.oDataOptions.query.endsWith('+Id:(' + parent.Id + ' 909)'));
    assert.match(parents.oDataOptions.query, /IsVisible:true/);
    parents.resolve([parent, { ...parent, Id: 909, IsVisible: false }, { ...parent, Id: 999 }]);
    const loaded = await settle(ui);
    assert.equal(text(loaded).split(parent.DisplayName).length, 2);
    assert.ok(find(loaded, node => node.props.to === '/timelines/one%20timeline'));
    assert.equal(state.requests.length, 3);
    assertReadOnly(state);
  } finally { ui.unmount(); }
});

test('progress follows the current occurrence order and saves only the chosen occurrence of a repeated work', async () => {
  const state = fixture();
  const work = item('media', 'Same work');
  const entries = [17, 18, 19].map(id => ({ id: String(id), mediaItem: work, timelineId: 80 }));
  const requests = [];
  state.progress = async (path, options) => {
    requests.push({ path, ...options });
    const items = [{ entryId: 17, status: 'read' }];
    if (options.body) items.push(...JSON.parse(options.body).changes);
    return { timelineId: 80, items, total: 3, completed: items.length, version: items.length };
  };
  const { default: PersonalProgress } = await import(compile('components/PersonalProgress.tsx', {
    react, 'react/jsx-runtime': jsx, '../context/useSharedAuth': auth,
    '../configuration': moduleUrl('export const environment={writable:true};'),
    '../services/sensenet': moduleUrl('export {};'),
    '../services/displayRepository': moduleUrl("export const sessionToken=()=> 'owner-one';"),
    '../services/nativeApi': moduleUrl('export const nativeRequest=(...args)=>globalThis.__libraryNavigationFixture.progress(...args);'),
    '../pages/Reader': widget('OccurrenceList'),
    '../pages/timelineOrder': moduleUrl('export const occurrenceId=row=>row.id;'),
  }));
  const ui = host(() => PersonalProgress({ timelineId: 80, entries }));
  const formData = globalThis.FormData;
  try {
    ui.flush();
    const list = tree => find(tree, node => node.type === 'OccurrenceList');
    const initial = await settle(ui);
    const marks = list(initial).props.progress;
    assert.match(text(marks(entries[0], 0)), /✓ Read/);
    assert.ok(find(marks(entries[1], 1), node => node.type === 'form'));
    entries.reverse();
    const sorted = ui.flush();
    assert.match(text(sorted), /Up next in this order: 1/);
    const form = find(list(sorted).props.progress(entries[0], 0), node => node.type === 'form');
    globalThis.FormData = class { get(key) { return key === 'status' ? 'watched' : '5'; } };
    await form.props.onSubmit({ preventDefault() {} });
    assert.equal(requests.length, 2);
    assert.equal(requests[1].path, '/progress/80');
    assert.equal(requests[1].method, 'POST');
    assert.deepEqual(JSON.parse(requests[1].body), { expectedVersion: 1, changes: [{ entryId: 19, status: 'watched', rating: 5 }] });
    assert.match(text(ui.flush()), /2 of 3 completed.*Up next in this order: 2/);
    state.auth = { isAuthenticated: false };
    assert.equal(list(ui.render()).props.progress, undefined);
  } finally { globalThis.FormData = formData; ui.unmount(); }
});
