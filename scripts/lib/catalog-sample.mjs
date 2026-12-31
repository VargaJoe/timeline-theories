import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execute } from '../assistant.mjs';

// Real public metadata searches. The only writable data is a fresh local list.
export async function verifyCatalog({ site, prefix, origin, editorSession, log, agentOnly }) {
  assert.equal(origin, 'https://localhost:8080');
  assert.match(prefix, /^club-[\da-f-]{36}$/);
  const title = 'Stories across time';
  const works = [
    { Title: 'Metropolis', MediaType: 'movie', ReleaseDate: '1927-01-10' },
    { Title: 'Firefly', MediaType: 'tvseries', ReleaseDate: '2002-09-20' },
    { Title: 'Foundation', MediaType: 'book', Author: 'Isaac Asimov', BookSeriesNumber: 1, PublicationYear: 1951 },
    { Title: 'Metropolis', MediaType: 'movie', ReleaseDate: '1927-01-10' },
  ];
  const [timelineId, ...ids] = await site.commit([
    { action: 'create', type: 'Timeline', fields: {
      Name: prefix, DisplayName: title, IsVisible: false, TimelineType: 'chronological', SortOrder: 'chronological',
    } },
    ...works.map((work, i) => ({ action: 'create', type: i === 2 ? 'BookMediaItem' : 'MediaItem', fields: {
      Name: prefix + '-media-' + i, DisplayName: work.Title, ...work,
    } })),
  ]);
  const link = site.link({ Name: prefix });
  const targets = [0, 1, 2, 3, 0];
  const entryIds = await site.commit(targets.map((target, i) => ({
    action: 'create', type: 'TimelineEntry', parentId: timelineId, fields: {
      Name: prefix + '-entry-' + i, DisplayName: works[target].Title, Position: i + 1,
      Notes: 'Part ' + (i + 1), MediaItem: ids[target],
    },
  })));
  log('private film, series and book fixtures created');
  const audit = await execute(site, { action: 'quality', link });
  assert.equal(audit.occurrences, 5);
  assert.equal(audit.mediaCount, 4);
  assert.equal(audit.duplicates.length, 1);
  assert.equal(audit.broken.length, 0);
  log('distinct media scan passed');
  const film = await site.read(ids[0]);
  log('saved movie identity', { year: film.Year, released: film.ReleaseDate, kind: film.MediaType });
  const metadata = await execute(site, { action: 'preview-metadata', mediaIds: ids.slice(0, 3),
    preferredSources: ['wikidata','tvmaze'], bookSources: ['openlibrary'] });
  log('public metadata preview', { fields: metadata.changes.map(row => Object.keys(row.fields)), skipped: metadata.skipped });
  assert.deepEqual(metadata.changes.map(row => row.id), ids.slice(0, 3));
  assert.ok(metadata.changes.every(row => row.sources.length && row.fields.CoverImageUrl));
  assert.equal(metadata.changes[2].fields.Author, undefined);
  assert.equal((await site.read(ids[0])).Description || '', '');
  const enriched = await execute(site, { action: 'apply-metadata', preview: metadata });
  assert.deepEqual(enriched.updated, ids.slice(0, 3));
  for (const change of metadata.changes) {
    const row = await site.read(change.id);
    assert.equal(row.CoverImageUrl, change.fields.CoverImageUrl);
  }
  log('three real provider saves verified');
  const preview = await execute(site, { action: 'preview-maintenance', link, request: {
    kind: 'bulk', entryIds: [entryIds[0], entryIds[4]], fields: { Importance: 'important' },
  } });
  assert.equal(preview.changes.length, 2);
  assert.deepEqual((await execute(site, { action: 'apply-maintenance', link, preview })).updated, [entryIds[0], entryIds[4]]);
  const merge = await execute(site, { action: 'preview-maintenance', link, request: {
    kind: 'consolidate', sourceId: ids[3], targetId: ids[0],
  } });
  assert.deepEqual(merge.changes.map(change => change.entryId), [entryIds[3]]);
  assert.equal((await site.entries(timelineId))[3].MediaItem, ids[3]);
  log('agent bulk update and merge preview verified');
  if (agentOnly) {
    await execute(site, { action: 'apply-maintenance', link, preview: merge });
  } else {
    await browserReview({ editorSession, url: origin + '/timelines/' + prefix, title, ids, log });
  }
  if (!agentOnly) assert.ok((await site.read(ids[3])).CoverImageUrl);
  const rows = await site.entries(timelineId);
  assert.deepEqual(rows.map(row => row.MediaItem), [ids[0], ids[1], ids[2], ids[0], ids[0]]);
  assert.deepEqual(rows.map(row => row.Id), entryIds);
  assert.deepEqual(rows.map(row => row.Notes), targets.map((_, i) => 'Part ' + (i + 1)));
  assert.equal((await site.read(ids[3])).Title, 'Metropolis');
  assert.equal((await execute(site, { action: 'quality', link })).duplicates.length, 0);
  log('duplicate consolidated, occurrences and source preserved');
}

async function browserReview({ editorSession, url, title, ids, log }) {
  const { page, context } = await editorSession(url, title);
  const out = 'temp/m9-screenshots';
  await fs.mkdir(out, { recursive: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: out + '/' + name + '.png', fullPage: !['metadata', 'sources'].includes(name), animations: 'disabled',
      mask: [page.locator('.tt-logout span')], maskColor: '#526461' });
  };
  try {
    // Only the three fixed public image hosts used by these works are
    // allowed through the local smoke test's default external-request block.
    await context.route(/^https:\/\/(?:thumb\.wikimedia\.org|upload\.wikimedia\.org|static\.tvmaze\.com)\//,
      route => route.request().resourceType() === 'image' && route.request().method() === 'GET' ? route.continue() : route.abort());
    page.on('response', response => {
      const target = new URL(response.url());
      if (response.status() >= 400 && target.origin === editorOrigin) log('local response', { path: target.pathname, status: response.status() });
    });
    const editorOrigin = new URL(url).origin;
    page.setDefaultTimeout(30000);
    await button('Edit mode').click();
    await button('More actions').click();
    await page.getByText('Data quality', { exact: true }).click();
    await button('Check data quality').click();
    await page.getByText('Possible duplicates (1)', { exact: true }).or(page.getByRole('alert')).first().waitFor();
    assert.deepEqual(await page.getByRole('alert').allTextContents(), []);
    await page.getByLabel('Use this record').selectOption(String(ids[0]));
    await shot('quality');
    await button('Preview replacing #' + ids[3]).click();
    await button('Apply changes (1)').waitFor();
    await shot('merge');
    await button('Cancel preview').click();
    await button('Back to entries').click();
    await page.setViewportSize({ width: 390, height: 844 });
    for (const index of [1, 5]) await page.getByLabel('Select entry ' + index, { exact: true }).check();
    await page.getByRole('combobox', { name: 'Importance' }).selectOption('essential');
    await button('Preview changes (2)').click();
    await button('Apply changes (2)').waitFor();
    await shot('bulk');
    await button('Apply changes (2)').click();
    await page.getByText('Updated 2 entries.', { exact: true }).waitFor();
    if (await button('Clear selection').isVisible()) await button('Clear selection').click();
    await page.getByLabel('Select entry 4', { exact: true }).check();
    await button('Update shared media').click();
    await page.getByText('Film and TV sources', { exact: true }).click();
    for (const source of ['OMDb', 'TMDB', 'TVmaze']) await page.getByLabel(source, { exact: true }).uncheck();
    await shot('sources');
    await button('Preview metadata').click();
    await page.locator('.tt-proposal').first().waitFor({ timeout: 50000 });
    await page.locator('.tt-proposal img').evaluate(image => image.decode().catch(() => {}));
    await shot('metadata');
    await page.locator('.tt-proposal input[type="checkbox"]').check();
    await button('Save selected (1)').click();
    await page.getByText(/^Updated 1 works?\.$/).waitFor();
    await button('Done').click();
    await button('More actions').click();
    await page.getByText('Data quality', { exact: true }).click();
    await button('Check data quality').click();
    await page.getByLabel('Use this record').selectOption(String(ids[0]));
    await button('Preview replacing #' + ids[3]).click();
    await button('Apply changes (1)').click();
    await page.getByText('Updated 1 entry.', { exact: true }).waitFor();
    await shot('result');
    log('browser confirmed selected bulk edit and duplicate consolidation');
  } catch (error) {
    await shot('problem');
    log('catalog browser failure', { alert: (await page.getByRole('alert').allTextContents()).join(' ').slice(0,180) });
    throw error;
  } finally { await context.close(); }
}
