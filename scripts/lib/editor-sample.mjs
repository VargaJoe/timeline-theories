import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

// Optional integration test for the stock local SNAuth stack. No remote
// repository or external image request is needed to replay a saved sample.
export async function verifyEditor({ site, prefix, origin, editorSession, log, owned }) {
  assert.equal(origin, 'https://localhost:8080');
  const { title, films } = JSON.parse(await fs.readFile('temp/m7c-sample.json', 'utf8'));
  assert.equal(films.length, 3);
  const output = 'temp/m7c-screenshots';
  await fs.mkdir(output, { recursive: true });
  const [timelineId, ...ids] = await site.commit([
    { action: 'create', type: 'Timeline', fields: {
      Name: prefix, DisplayName: title, IsVisible: false, TimelineType: 'chronological', SortOrder: 'chronological',
    } },
    ...films.map((film, index) => ({ action: 'create', type: 'MediaItem', fields: {
      Name: prefix + '-film-' + index, DisplayName: film.title, Title: film.title, MediaType: 'movie', ReleaseDate: film.releaseDate,
    } })),
  ]);
  log('private timeline and media created');
  for (const [index, id] of ids.entries()) {
    const command = { action: 'cover', targetId: id, mimeType: 'image/jpeg', bytesBase64: films[index].jpeg, fileName: 'poster.jpg' };
    if (!site.direct?.([command])) command.expectedRevision = (await site.read(id)).revision;
    await site.commit([command]);
  }
  const occurrences = await site.commit(ids.map((id, index) => ({
    action: 'create', type: 'TimelineEntry', parentId: timelineId, fields: {
      Name: prefix + '-item-' + index, DisplayName: films[index].title, Position: index + 1, MediaItem: id,
    },
  })));
  log('entry fixture ready');
  // Repository searches can briefly lag behind direct SN Client writes.
  const checkEntries = async verify => {
    for (let attempt = 0; ; attempt++) {
      const rows = await site.entries(timelineId);
      try { verify(rows); return; }
      catch (error) {
        if (error.code !== 'ERR_ASSERTION' || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
  };
  const url = origin + '/timelines/' + prefix;
  const { context, page } = await editorSession(url, title);
  const button = name => page.getByRole('button', { name, exact: true });
  const shot = async name => {
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(output, name + '.png'), fullPage: true, animations: 'disabled', mask: [page.locator('.tt-logout span')], maskColor: '#526461' });
  };
  const writes = [], requests = [];
  page.on('request', request => {
    const target = new URL(request.url());
    if (target.origin !== 'https://localhost:41016') return;
    requests.push(request.method());
    if (['POST','PATCH','DELETE'].includes(request.method())) writes.push(request.method());
  });
  try {
    await page.getByLabel('View by').selectOption('release');
    await button('Edit mode').click();
    await button('Edit curated order').click();
    const handle = page.getByLabel('Drag entry 1', { exact: true });
    await handle.focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Space');
    await page.locator('.tt-move').first().filter({ hasText: films[1].title }).waitFor({ timeout: 5000 });
    await button('Cancel').click();
    await button('View mode').click();
    await page.getByLabel('View by').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('order'), 'release');
    assert.equal(writes.length, 0);
    await page.getByLabel('View by').selectOption('manual');
    await button('Edit mode').click();
    await button('Reorder').waitFor();
    await page.getByTitle('Edit Entry', { exact: true }).nth(2).waitFor();
    await page.locator('.tt-stop img').nth(2).waitFor({ timeout: 15000 });
    await shot('timeline');
    await button('Timeline details').click();
    await button('Edit images').click();
    await page.getByRole('heading', { name: 'List cover', exact: true }).waitFor({ timeout: 10000 });
    await shot('details');
    await button('Close images').click();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(title + ' edited');
    const before = writes.length;
    const start = Date.now(), seen = requests.length;
    await button('Save').click();
    await page.getByRole('heading', { name: title + ' edited', exact: true }).waitFor();
    log('title saved', { ms: Date.now() - start, repositoryMethods: requests.slice(seen) });
    assert.deepEqual(writes.slice(before), ['PATCH']);
    assert.equal((await site.read(timelineId)).DisplayName, title + ' edited');
    await button('Timeline details').click();
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill(title);
    await button('Save').click();
    await button('More actions').click();
    await page.getByText('ZIP import and export', { exact: true }).click();
    await shot('tools');
    const download = page.waitForEvent('download', { timeout: 35000 });
    await button('Export Timeline').click();
    const file = await download;
    const count = writes.length;
    await page.locator('input[accept=".zip"]').setInputFiles({
      name: 'timeline.zip', mimeType: 'application/zip', buffer: await fs.readFile(await file.path()),
    });
    await button('Import into this timeline').waitFor({ timeout: 30000 });
    await shot('preview');
    await button('Cancel').click();
    assert.equal(writes.length, count);
    log('ZIP preview and cancellation passed');
    await button('Back to entries').click();
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('mobile');
    await button('Reorder').click();
    await button('Move entry 1 down').click();
    await shot('order');
    await button('Save order').click();
    await button('Reorder').waitFor();
    await checkEntries(rows => assert.deepEqual(rows.map(row => row.Id), [occurrences[1], occurrences[0], occurrences[2]]));
    await page.getByTitle('Edit Entry', { exact: true }).first().click();
    await page.getByPlaceholder('Optional notes about this entry...').fill('Opening scene');
    await shot('entry');
    await button('Save Changes').click();
    await page.getByText('Opening scene', { exact: true }).waitFor();
    await checkEntries(rows => assert.equal(rows.find(row => row.Id === occurrences[1])?.Notes, 'Opening scene'));
    await page.getByLabel('Select entry 1', { exact: true }).check();
    await page.getByLabel('Select entry 2', { exact: true }).check();
    await page.getByLabel('Story arc').fill('The Trinity films');
    await shot('selection');
    await button('Clear selection').click();
    await button('+ Add entry').click();
    await page.getByPlaceholder('Search media...').fill(films[2].title.split(' ')[0]);
    const film = page.getByRole('listitem').filter({ hasText: '#' + ids[2] });
    await film.getByRole('button', { name: 'Select' }).click();
    await page.getByText('Configure Timeline Entry', { exact: true }).waitFor();
    assert.equal(await page.locator('.tt-entry-picker input[type=number]').inputValue(), '4');
    assert.equal(new URL(page.url()).pathname, new URL(url).pathname);
    await shot('picker');
    await button('Add to Timeline').click();
    await page.getByText('Entry added.', { exact: true }).waitFor();
    await checkEntries(appended => {
      assert.equal(appended.length, 4);
      assert.equal(appended[3].MediaItem, ids[2]);
      assert.ok(!occurrences.includes(appended[3].Id));
    });
    page.once('dialog', dialog => dialog.accept());
    await button('Remove entry 4 from list').click();
    await page.getByText('Entry removed. The shared media item is unchanged.', { exact: true }).waitFor();
    await checkEntries(rows => assert.equal(rows.length, 3));
    assert.equal((await site.read(ids[2])).DisplayName, films[2].title);
    log('repeated occurrence created and removed, shared media preserved');
    await page.goto(origin + '/create');
    await page.getByPlaceholder('Enter timeline title...').fill(title);
    await page.getByPlaceholder('Enter timeline url slug...').waitFor();
    await shot('create');
    const name = prefix + '-new';
    await page.getByPlaceholder('Enter timeline url slug...').fill(name);
    await button('Create Timeline').click();
    await page.waitForURL(origin + '/timelines/' + name, { timeout: 15000 });
    const created = await site.lookup(site.link({ Name: name }));
    assert.equal(created.Name, name);
    assert.equal(created.DisplayName, title);
    owned.set(created.Id, { type: 'Timeline', name });
    assert.equal(created.IsVisible, false);
    log('editor mobile, manual order, notes, selection, reuse and timeline creation passed');
  } catch (error) {
    const alert = await page.getByRole('alert').allTextContents();
    log('editor check failed', { alert: alert.join(' ').slice(0, 170) });
    throw error;
  } finally { await context.close(); }
}
