import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createClient } from './m1-client.mjs';
import { connect } from './list-assistant.mjs';
import { execute } from './assistant.mjs';
import { authenticate } from './m0-snauth-smoke.cjs';
import local from './m0-local-api.cjs';

const require = createRequire(import.meta.url);
const origin = 'https://localhost:8080';
const config = { baseUrl: origin + '/api/v1', repository: local.REPOSITORY, authority: local.AUTHORITY,
  project: '/Root/Content/timelines', caFile: path.join(local.ROOT, 'certificates/localhost.pem') };
assert.equal(config.repository, 'https://localhost:41016');
assert.equal(config.authority, 'https://localhost:41017');
let client, handlers;
const prefix = 'club-' + randomUUID();
const dir = path.join(local.ROOT, prefix);
const receipts = [], grants = [], owned = new Map();
const log = (step, data = {}) => console.log(JSON.stringify({
  step, ...data, seconds: Math.round(performance.now()) / 1000,
  ...(handlers && { cumulative: handlers.counts }),
}));
const save = receipt => {
  fs.writeFileSync(path.join(dir, receipt.planId + '.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  receipts.push(receipt);
};
const record = (result, commands) => {
  for (const { index, result: value } of result.completed) {
    const command = commands[index];
    if (command.action === 'create') {
      assert.ok(command.fields.Name.startsWith(prefix));
      owned.set(value.id, { type: command.type, name: command.fields.Name });
    }
  }
};
let owner, browser, original;
async function session() {
  const grant = await client.request('/grants', { method: 'POST', token: owner.token,
    body: { scopes: ['content:read', 'timelines:write', 'entries:write', 'media:write', 'covers:write'], expiresInSeconds: 3600 } });
  grants.push(grant.id);
  return connect(config, grant.token, save, { onComplete: record });
}
async function continueFromLink(url, note) {
  const site = await session();
  const timeline = await site.lookup(url);
  assert.ok(timeline.CoverImageBin?.Size > 0);
  const rows = await site.entries(timeline.Id);
  assert.equal(rows.length, 6);
  [rows[1], rows[2]] = [rows[2], rows[1]];
  return (await execute(site, { action: 'edit', link: url, order: rows.map(row => row.Id), notes: { [rows.at(-1).Id]: note } })).entries;
}
async function verifyBrowser(url, title, rows) {
  const context = await browser.newContext({ viewport: { width: 1380, height: 900 } });
  await context.route('**/*', route => [origin, config.repository, config.authority].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const page = await context.newPage();
  const editor = local.readAccounts().editor;
  await page.goto(origin + '/timelines?filter=c');
  await page.getByText('Timeline Library', { exact: true }).waitFor();
  assert.equal(await page.getByText(title, { exact: true }).count(), 0);
  await page.goto(url);
  await page.getByText('This timeline is unavailable.', { exact: true }).waitFor();
  await page.getByRole('button', { name: /Login with SNAuth/ }).click();
  await page.waitForURL(link => link.origin === config.authority);
  await page.locator('#LoginName').first().fill(editor.loginUsername);
  await page.locator('input[type="password"]').fill(editor.password);
  await page.getByRole('button', { name: /^Login$|^Log in$|^Sign in$/i }).click();
  await page.waitForURL(link => link.origin === origin);
  await page.getByRole('button', { name: /Logout/ }).waitFor();
  await page.goto(url);
  await page.getByRole('button', { name: 'Edit mode' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTitle('Edit Entry', { exact: true }).nth(5).waitFor();
  assert.equal(await page.getByTitle('Edit Entry', { exact: true }).count(), 6);
  const text = await page.locator('body').innerText();
  let index = -1;
  for (const row of rows) {
    const next = text.indexOf(row.Notes);
    assert.ok(next > index, 'Missing or misplaced note ' + row.Notes);
    index = next;
  }
  log('SNAuth mobile editor verified');
  await page.getByTitle('Edit Timeline', { exact: true }).click();
  await page.locator('input[type="text"]').first().fill(title + ' edited');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByTitle('Edit Timeline', { exact: true }).waitFor();
  await page.getByText(title + ' edited', { exact: true }).first().waitFor();
  await context.close();
}
async function verifyPublication(site, club) {
  const { permissions, READ_PERMISSIONS } = require('./m0-acl.cjs');
  const id = club.timeline.Id;
  const edited = await site.lookup(club.link);
  assert.equal(edited.DisplayName, club.timeline.DisplayName + ' edited');
  assert.equal(owned.get(id).name, edited.Name);
  const task = { action: 'publish', link: club.link };
  await assert.rejects(execute(site, task), /visitor access/);
  assert.equal((await site.read(id)).IsVisible, false);
  // Only test setup can grant Visitor access on this newly created fixture.
  await permissions(id, [{ identity: '/Root/IMS/BuiltIn/Portal/Visitor', ...READ_PERMISSIONS }]);
  const published = await execute(site, task);
  assert.equal(published.entries, 6);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route('**/*', route => [origin, config.repository, config.authority].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  await page.goto(origin + '/timelines?q=' + encodeURIComponent(edited.DisplayName));
  const card = page.getByText(edited.DisplayName, { exact: true });
  await card.first().waitFor();
  await card.first().click();
  await page.getByLabel('View by').selectOption('release');
  await page.getByText('Discussion topic 5', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('order'), 'release');
  await page.reload();
  await page.getByText('Discussion topic 1', { exact: true }).waitFor();
  const body = await page.locator('body').innerText();
  assert.ok(body.indexOf('Discussion topic 5') >= 0 && body.indexOf('Discussion topic 5') < body.indexOf('Discussion topic 1'));
  await page.close();
  log('public mobile search, direct link and release order');
}
async function main() {
  fs.mkdirSync(dir);
  if (process.argv.includes('--local-handlers')) {
    const { localHandlers } = await import('./lib/assistant-local.mjs');
    handlers = await localHandlers(path.join(dir, 'blobs'), path.dirname(config.caFile));
    config.baseUrl = handlers.baseUrl;
  }
  client = createClient(config);
  await client.verify();
  owner = await authenticate('editor');
  original = await session();
  const site = original;
  const playwright = require(process.env.M0_PLAYWRIGHT_MODULE_PATH || path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'));
  browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.M0_CHROMIUM_EXECUTABLE_PATH ||
    path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright', 'chromium-1234', 'chrome-win64', 'chrome.exe') });
  const title = 'Club ' + prefix;
  const films = Array.from({ length: 5 }, (_, i) => ({ title: prefix.replaceAll('-', '') + 'film' + i, year: 2005 - i, releaseDate: (2005 - i) + '-01-11' }));
  const sessions = [0,1,2,3,4,0].map((film, i) => ({ film, notes: 'Discussion topic ' + (i + 1) }));
  const [existing, empty] = await site.commit([
    { action: 'create', type: 'MediaItem', fields: { Name: prefix + '-existing', DisplayName: films[0].title, Title: films[0].title, MediaType: 'movie', ReleaseDate: films[0].releaseDate } },
    { action: 'create', type: 'Timeline', fields: { Name: prefix + '-empty', DisplayName: title + ' companion', IsVisible: false, TimelineType: 'chronological', SortOrder: 'chronological' } },
  ]);
  const denied = async id => assert.ok([403,404].includes((await client.rawRequest('/content/' + id)).status), 'Private stock fixtures required');
  await denied(empty);
  log('private stock fixture', { prefix });
  const canvasPage = await browser.newPage();
  const bytesBase64 = await canvasPage.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 480; canvas.height = 720;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#14253a'; ctx.fillRect(0, 0, 480, 720);
    ctx.fillStyle = '#ffe4a3'; ctx.font = 'bold 64px sans-serif'; ctx.fillText('Film club', 60, 360);
    return canvas.toDataURL().split(',')[1];
  });
  await canvasPage.close();
  const club = await execute(site, { action: 'film-club', privateParentVerified: true, cover: { mimeType: 'image/png', bytesBase64 }, name: prefix, title, description: 'Six discussions, five films.', films, sessions });
  assert.equal(club.reused, 1);
  assert.equal(club.rows[0].MediaItem, existing);
  assert.equal(new Set(club.rows.map(row => row.MediaItem)).size, 5);
  const receipt = receipts.at(-1);
  const replay = await site.resume(JSON.parse(fs.readFileSync(path.join(dir, receipt.planId + '.json'))));
  assert.deepEqual(replay.completed.map(item => item.result.id), club.rows.map(row => row.Id));
  await denied(club.timeline.Id);
  const visitors = await client.request('/timelines?search=' + prefix);
  assert.equal(visitors.items.length, 0);
  log('creation and replay', { count: club.rows.length, reused: club.reused });
  const after = await continueFromLink(club.link, 'Revisit the opening sequence');
  assert.deepEqual(after.map(row => row.Id), [0,2,1,3,4,5].map(i => club.rows[i].Id));
  assert.equal(after[0].Notes, sessions[0].notes);
  assert.equal(after.at(-1).Notes, 'Revisit the opening sequence');
  const current = await site.read(club.timeline.Id);
  assert.ok(current.CoverImageBin?.Size > 0);
  log('fresh grant, order, cover and repeated film');
  const report = await execute(site, { action: 'audit' });
  assert.ok(report.findings.some(row => row.id === empty && row.empty && row.missingDescription));
  await execute(site, { action: 'describe', lists: [{ link: site.link(await site.read(empty)), description: 'Second series' }] });
  assert.equal((await site.read(empty)).Description, 'Second series');
  assert.equal((await site.read(current.Id)).revision, current.revision);
  log('catalog audit', { inspected: report.inspected });
  await verifyBrowser(origin + new URL(club.link).pathname, title, after);
  await verifyPublication(site, club);
}

async function cleanup() {
  await browser?.close();
  const errors = [];
  const groups = [['TimelineEntry'], ['Timeline'], ['MediaItem','BookMediaItem']];
  for (const types of groups) {
    const deletes = [];
    for (const [id, fixture] of owned) {
      if (!types.includes(fixture.type)) continue;
      try {
        const row = await original.read(id);
        assert.equal(row.Name, fixture.name);
        assert.equal(row.Type, fixture.type);
        assert.ok(row.Path.startsWith(config.project + '/'));
        deletes.push({ action: 'delete', targetId: id, expectedRevision: row.revision });
      } catch (error) { errors.push([id, error.code || error.message]); }
    }
    try { await original.commit(deletes); }
    catch (error) { errors.push([types, error.code || error.message]); }
  }
  for (const id of grants) await client.request('/grants/' + id + '/revoke', { method: 'POST', token: owner.token, body: {} });
  log('cleanup', { fixtures: owned.size, errors });
  assert.equal(errors.length, 0);
}
main().catch(error => {
  console.error(error.code, error.message, error.stack?.split('\n').slice(1,5));
  process.exitCode = 1;
}).finally(cleanup).finally(() => handlers?.close());
