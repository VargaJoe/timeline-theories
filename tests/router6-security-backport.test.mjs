import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { applyRouter6SecurityBackport, router6Packages, router6BackportTargets } from '../client/scripts/router6-security-backport.mjs';

const clientRoot = fileURLToPath(new URL('../client/', import.meta.url));
const hash = source => createHash('sha256').update(source).digest('hex');
const mixedDestinations = ['//foo', String.raw`\\foo`, String.raw`/\foo`, String.raw`\/foo`];
const mixedSameOriginLinks = mixedDestinations.map(destination => destination.replace('foo', 'timeline.example/inside'));
const externalLinks = ['https://other.invalid/file', '//other.invalid/file', String.raw`\\other.invalid/file`];

async function originalFixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'timeline-router6-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of Object.keys(router6Packages)) {
    const relative = path.join('node_modules', name, 'package.json');
    await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
    await writeFile(path.join(directory, relative), await readFile(path.join(clientRoot, relative)));
  }
  const originals = new Map();
  for (const target of router6BackportTargets) {
    let source = await readFile(path.join(clientRoot, 'node_modules', target.file), 'utf8');
    // Reconstruct registry bytes if postinstall already patched this checkout.
    // The pinned original digest independently checks that reconstruction.
    if (hash(source) === target.patched) {
      for (const [before, after] of [...target.replacements].reverse()) {
        assert.equal(source.split(after).length, 2, target.file);
        source = source.replace(after, () => before);
      }
    }
    assert.equal(hash(source), target.original, target.file);
    const destination = path.join(directory, 'node_modules', target.file);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, source);
    originals.set(destination, source);
  }
  return { directory, originals };
}

test('router6 install patch verifies exact originals, applies once, and verifies without writing', async t => {
  const { directory, originals } = await originalFixture(t);
  await assert.rejects(applyRouter6SecurityBackport(directory, { check: true }), /has not been applied/);
  for (const [file, source] of originals) assert.equal(await readFile(file, 'utf8'), source);
  assert.deepEqual(await applyRouter6SecurityBackport(directory), { changed: 7, checked: 7 });
  const patched = await Promise.all([...originals.keys()].map(file => readFile(file, 'utf8')));
  assert.deepEqual(await applyRouter6SecurityBackport(directory), { changed: 0, checked: 7 });
  assert.deepEqual(await applyRouter6SecurityBackport(directory, { check: true }), { changed: 0, checked: 7 });
  assert.deepEqual(await Promise.all([...originals.keys()].map(file => readFile(file, 'utf8'))), patched);
});

test('router6 patch rejects an unsupported version before any runtime mutation', async t => {
  const { directory, originals } = await originalFixture(t);
  const metadataPath = path.join(directory, 'node_modules/react-router-dom/package.json');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  metadata.version = '7.18.7';
  await writeFile(metadataPath, JSON.stringify(metadata));
  await assert.rejects(applyRouter6SecurityBackport(directory), /requires react-router-dom@6\.30\.6/);
  for (const [file, source] of originals) assert.equal(await readFile(file, 'utf8'), source);
});

test('router6 patch rejects same-version metadata changes rather than rewriting peer constraints', async t => {
  const { directory, originals } = await originalFixture(t);
  const metadataPath = path.join(directory, 'node_modules/react-router-dom/package.json');
  const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
  metadata.peerDependencies.react = '>=18';
  await writeFile(metadataPath, JSON.stringify(metadata));
  await assert.rejects(applyRouter6SecurityBackport(directory), /Unrecognized router package metadata/);
  for (const [file, source] of originals) assert.equal(await readFile(file, 'utf8'), source);
});

test('router6 patch preflights every distribution and rejects late tampering without partial writes', async t => {
  const { directory, originals } = await originalFixture(t);
  const [lastFile, lastSource] = [...originals].at(-1);
  const tampered = `${lastSource}\n// unexpected edit\n`;
  await writeFile(lastFile, tampered);
  await assert.rejects(applyRouter6SecurityBackport(directory), /Unrecognized router distribution/);
  for (const [file, source] of originals) assert.equal(await readFile(file, 'utf8'), file === lastFile ? tampered : source);
});

function runBoundedChild(source, env = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: clientRoot, encoding: 'utf8', timeout: 8000, maxBuffer: 128 * 1024,
    env: { ...process.env, ...env }, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('actual ESM/CJS/UMD router imports retain ordinary matches and bound malicious slash matching', async () => {
  await applyRouter6SecurityBackport(clientRoot, { check: true });
  runBoundedChild(`
    import assert from 'node:assert/strict';
    import { readFile } from 'node:fs/promises';
    import { createRequire } from 'node:module';
    import path from 'node:path';
    const require = createRequire(path.join(process.cwd(), 'package.json'));
    const esm = await readFile('node_modules/@remix-run/router/dist/router.js', 'utf8');
    const routers = [await import('data:text/javascript;base64,' + Buffer.from(esm).toString('base64')),
      require('@remix-run/router'),
      require('@remix-run/router/dist/router.umd.js'),
      require('@remix-run/router/dist/router.umd.min.js')];
    for (const router of routers) {
      assert.equal(router.matchPath('/', '///').pathnameBase, '/');
      const regular = router.matchPath('/timelines/:id', '/TIMELINES/Alien%20Universe///');
      assert.equal(regular.params.id, 'Alien%20Universe');
      assert.equal(regular.pathnameBase, '/TIMELINES/Alien%20Universe');
      assert.equal(router.matchPath({path:'/timelines/:id',caseSensitive:true}, '/TIMELINES/a'), null);
      const splat = router.matchPath('/files/*', '/files/a%2Fb///');
      assert.equal(splat.pathnameBase, '/files');
      assert.equal(splat.params['*'], 'a/b///');
      assert.equal(router.matchRoutes([{path:'/timelines/:id'}], '/timelines/Alien%20Universe')[0].params.id, 'Alien Universe');
      for (const destination of ${JSON.stringify(mixedDestinations)}) {
        assert.equal(router.resolvePath(destination).pathname, '/foo');
      }
      assert.equal(router.resolvePath(${JSON.stringify(String.raw`\foo`)}, '/').pathname, '/foo');
      assert.equal(router.resolvePath(${JSON.stringify(String.raw`\foo`)}, '/parent').pathname, '/foo');
      assert.equal(router.resolvePath('/timelines/a%2Fb').pathname, '/timelines/a%2Fb');
      assert.equal(router.resolvePath('../file', '/parent/child///').pathname, '/parent/file');
      const malicious = '/prefix/' + '/'.repeat(250000) + 'suffix';
      assert.equal(router.matchPath('*', malicious).pathnameBase, '/');
      assert.equal(router.matchPath('/prefix/*', malicious).pathnameBase, '/prefix');
      assert.equal(router.matchRoutes([{path:'*'}], malicious)[0].pathnameBase, '/');
      assert.equal(router.normalizePathname(malicious), malicious);
    }
    console.log('four actual router distributions passed');
  `);
});

for (const mode of ['development', 'production']) {
  test(`actual DOM ${mode} main preserves external links and normalizes mixed same-origin links`, async () => {
    await applyRouter6SecurityBackport(clientRoot, { check: true });
    runBoundedChild(`
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import path from 'node:path';
      const require = createRequire(path.join(process.cwd(), 'package.json'));
      const React = require('react');
      const {renderToStaticMarkup} = require('react-dom/server');
      require('react-dom');
      globalThis.window = {location:{href:'https://timeline.example/home'},document:{createElement(){}}};
      const {Router,Link} = require('react-router-dom');
      const render = to => {
        let destination;
        const navigator = {createHref(location){destination=location;return location.pathname + (location.search||'') + (location.hash||'');},push(){},replace(){},go(){}};
        const html = renderToStaticMarkup(React.createElement(Router, {location:'/home',navigator}, React.createElement(Link, {to}, 'go')));
        return {html,destination};
      };
      // Router warns about layout effects when rendered on a server.
      console.error = () => {};
      for (const to of ${JSON.stringify(mixedSameOriginLinks)}) {
        assert.equal(render(to).destination.pathname, '/inside');
      }
      for (const to of ${JSON.stringify(externalLinks)}) {
        assert.ok(render(to).html.includes('href="' + to + '"'));
      }
      assert.equal(render('/timelines/a%2Fb').destination.pathname, '/timelines/a%2Fb');
      console.log('actual DOM ${mode} dispatcher passed');
    `, { NODE_ENV: mode });
  });
}

test('actual dynamic navigation callsites encode content names before real Router resolution', async () => {
  const require = createRequire(path.join(clientRoot, 'package.json'));
  const ts = require('typescript');
  const files = {
    'components/TimelineCreateForm.tsx': 1,
    'pages/TimelineEntryCreatePage.tsx': 1,
    'pages/MediaLibraryPage.tsx': 1,
    'pages/TimelineDetail.tsx': 2,
    'pages/Reader.tsx': 1,
    'pages/MediaItemViewPage.tsx': 1,
    'pages/TimelineEditorPage.tsx': 4,
    'pages/TimelineListPage.tsx': 1,
  };
  const routes = [];
  for (const [file, expectedCount] of Object.entries(files)) {
    const text = await readFile(path.join(clientRoot, file), 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const bindings = new Map();
    const destinations = [];
    let importsHelper = false;
    function inspect(node) {
      if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === '../routeSegment.mjs') {
        importsHelper ||= node.importClause?.namedBindings?.elements?.some(element => element.name.text === 'routeSegment' && !element.propertyName);
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) bindings.set(node.name.text, node.initializer);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'navigate') destinations.push(node.arguments[0]);
      if (ts.isJsxAttribute(node) && node.name.text === 'to' && node.initializer && ts.isJsxExpression(node.initializer)) destinations.push(node.initializer.expression);
      ts.forEachChild(node, inspect);
    }
    inspect(source);
    assert.ok(importsHelper, `${file} must import the actual shared segment encoder`);
    let dynamicCount = 0;
    for (const destination of destinations) {
      if (destination.getText(source) === '-1') continue; // History back, not a content route.
      if (ts.isStringLiteral(destination) || ts.isNoSubstitutionTemplateLiteral(destination)) continue;
      assert.ok(ts.isTemplateExpression(destination), `${file}: unsupported dynamic destination bypasses the segment policy`);
      assert.ok(['/timelines/', '/media-library/'].includes(destination.head.text), `${file}: missing fixed route prefix`);
      assert.equal(destination.templateSpans.length, 1, `${file}: dynamic route must contain one encoded content segment`);
      const span = destination.templateSpans[0];
      let segment = span.expression;
      let binding = '';
      if (ts.isIdentifier(segment)) {
        const initializer = bindings.get(segment.text);
        assert.ok(initializer, `${file}: unknown dynamic route binding`);
        binding = `const ${segment.text} = ${initializer.getText(source)};`;
        segment = initializer;
      }
      assert.ok(ts.isCallExpression(segment) && ts.isIdentifier(segment.expression) && segment.expression.text === 'routeSegment', `${file}: content name bypasses routeSegment`);
      assert.ok(['', '/add-entry'].includes(span.literal.text), `${file}: unexpected route suffix`);
      routes.push({ file, prefix: destination.head.text, suffix: span.literal.text, code: `${binding}return (${destination.getText(source)});` });
      dynamicCount++;
    }
    assert.equal(dynamicCount, expectedCount, `${file}: update the reviewed navigation inventory deliberately`);
  }
  await applyRouter6SecurityBackport(clientRoot, { check: true });
  runBoundedChild(`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    import path from 'node:path';
    import {routeSegment} from './routeSegment.mjs';
    const require=createRequire(path.join(process.cwd(),'package.json'));
    const router=require('@remix-run/router');
    const names=${JSON.stringify(['Alien - Predator', 'árvíztűrő', String.raw`\other.invalid`, String.raw`/\other.invalid`, String.raw`\\other.invalid`, String.raw`../\other.invalid`, String.raw`../../../../\other.invalid`, String.raw`..\other.invalid`, '..' + String.fromCharCode(9) + String.raw`/\other.invalid`, '..' + String.fromCharCode(10, 13) + String.raw`/\other.invalid`, '//other.invalid/x', 'https://other.invalid/x', '%2F%5Cother.invalid', 'a#b?c%20', '.', '..'])};
    for(const route of ${JSON.stringify(routes)}) {
      // These are actual reviewed TSX destination expressions, not parallel test
      // implementations of the route builders.
      const build=new Function('routeSegment','timeline','timelineName','item','entry',route.code);
      for(const name of names) {
        const destination=build(routeSegment,{name,Name:name},name,{Name:name},{mediaItem:{Name:name}});
        const resolved=router.resolvePath(destination,'/current');
        const browserUrl=new URL(resolved.pathname+resolved.search+resolved.hash,'https://timeline.example');
        assert.equal(browserUrl.origin,'https://timeline.example',route.file+': '+name);
        assert.equal(browserUrl.search,'');
        assert.equal(browserUrl.hash,'');
        // Dot-only names have ordinary URL dot-segment semantics but remain
        // same-origin. Separator-bearing attack payloads retain the route prefix.
        if(name!=='.'&&name!=='..') {
          assert.ok(browserUrl.pathname.startsWith(route.prefix),route.file+': '+name);
          const matches=router.matchRoutes([{path:route.prefix+':id'+route.suffix}],browserUrl.pathname);
          assert.ok(matches,route.file+': encoded name must stay one routable segment');
          const expected=route.file==='pages/TimelineListPage.tsx'?name.toLowerCase():name;
          // Router 6 already treats literal "%2F" specially while decoding
          // params. Check origin/one-segment containment for that payload above;
          // this backport does not change its historical parameter decoding.
          if(!expected.includes('%2F')) assert.equal(matches[0].params.id,expected,route.file+': name must round-trip');
        }
      }
    }
    console.log('ten actual navigation templates preserve local origin');
  `);
});
