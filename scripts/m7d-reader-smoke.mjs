// Anonymous fixture check. Run with node scripts/m7d-reader-smoke.mjs [origin].
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.M0_PLAYWRIGHT_MODULE_PATH || path.join(os.homedir(),
  '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules', 'playwright'));
const origin = new URL(process.argv[2] || 'https://timelines.vargajoe.hu').origin;
const library = origin + '/timelines?filter=w';
const folder = fileURLToPath(new URL('../temp/m7d-screenshots/', import.meta.url));
const results = [];
const problems = [];
const editorChunk = /\/(?:TimelineEditorPage|EditorDetails|TimelineEntryCreatePage|MediaEditorActions|snMediaEditor|TimelineCreatePage|MediaItemCreatePage|PersonalProgress|react-quill)(?:-|\.)/i;
const card = '.tt-link[href="/timelines/western-brothers"]';
const timeline = '.tt-stop:nth-child(3) h2 a';
const combined = '.tt-stop:nth-child(5) h2 a';
const entryIds = page => page.locator('.tt-stop').evaluateAll(rows => rows.map(row => row.id));

async function reader(browser, mobile, width = mobile ? 390 : 1440) {
  const profile = width === 320 ? 'narrow-dark' : mobile ? 'mobile-dark' : 'desktop-light';
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 680 : mobile ? 844 : 900 },
    isMobile: mobile, hasTouch: mobile, colorScheme: mobile ? 'dark' : 'light',
  });
  page.setDefaultTimeout(30000);
  // Exercise the copy fallback without ever overwriting the system clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    document.addEventListener('click', () => performance.mark('reader-click'), true);
  });
  const requests = [];
  page.on('pageerror', error => problems.push(error.message));
  page.on('request', request => {
    const url = new URL(request.url());
    if (!/^https?:$/.test(url.protocol)) return;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) problems.push('Unexpected ' + request.method());
    if (editorChunk.test(url.pathname)) problems.push('Editor asset ' + url.pathname);
    requests.push(url.pathname);
  });
  async function screenshot(step) {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert.ok(overflow <= 1, profile + ' ' + step + ' overflows by ' + overflow + 'px');
    await page.screenshot({ path: path.join(folder, profile + '-' + step + '.png'), animations: 'disabled' });
  }
  async function visibleArtwork() {
    const handle = await page.waitForFunction(() => {
      const visible = [...document.querySelectorAll('[data-image-state]')].filter(el => {
        const { top, bottom } = el.getBoundingClientRect();
        return top < innerHeight && bottom > 0;
      });
      if (visible.length && visible.every(el => el.dataset.imageState === 'loaded')) return performance.now();
    });
    return handle.jsonValue();
  }
  // Sample the first observed frame with usable content. Count HTTP requests
  // through visible artwork readiness, including requests served from cache.
  async function measure(step, selector, action, cold = false) {
    requests.length = 0;
    await action();
    const ready = await page.waitForFunction(({ selector, cold }) => {
      if (!document.querySelector(selector)?.getClientRects().length) return false;
      const start = cold ? 0 : performance.getEntriesByName('reader-click').at(-1).startTime;
      return { start, usableMs: Math.round(performance.now() - start) };
    }, { selector, cold });
    const { start, usableMs } = await ready.jsonValue();
    const artworkMs = Math.round(await visibleArtwork() - start);
    const odata = requests.filter(p => /^\/odata\.svc\//i.test(p)).length;
    const images = requests.filter(p => /\/binaryhandler\.ashx$/i.test(p)).length;
    const result = { profile, step, cold, usableMs, artworkMs, http: requests.length, cms: odata + images, odata, images };
    results.push(result);
    console.log(JSON.stringify(result));
    await screenshot(step);
  }
  return { page, measure, screenshot, visibleArtwork };
}

async function journey(browser, mobile) {
  const { page, measure } = await reader(browser, mobile);
  const visit = url => page.goto(url, { waitUntil: 'domcontentloaded' });
  await measure('catalog', card, () => visit(library), true);
  const western = page.getByRole('link', { name: 'Western Brothers', exact: true });
  assert.equal(await page.getByLabel('First letter').inputValue(), 'w');
  await measure('timeline', timeline, () => mobile ? western.tap() : western.press('Enter'));
  assert.equal(await page.locator('h1').innerText(), 'Western Brothers');
  assert.equal((await entryIds(page)).length, 3);
  const ordering = page.getByLabel('View by');
  await ordering.focus();
  await page.keyboard.press('Tab');
  assert.ok(await page.getByRole('button', { name: 'Copy view link' }).evaluate(el => el.matches(':focus-visible')));
  const title = page.locator(timeline);
  await title.evaluate(el => el.scrollIntoView({ block: 'center' }));
  // Scrolling can start a previously offscreen poster request before the click.
  await page.locator('.tt-stop:nth-child(3) [data-image-state="loaded"]').waitFor();
  const before = (await title.boundingBox()).y;
  await measure('media', '.tt-detail-article h1', () => mobile ? title.tap() : title.press('Enter'));
  assert.match(await page.locator('h1').innerText(), /Troublemakers/);
  await measure('back', timeline, () => page.getByRole('button', { name: 'Back to Timeline', exact: true }).click());
  assert.ok(await title.evaluate(el => document.activeElement === el));
  assert.ok(Math.abs((await title.boundingBox()).y - before) <= 2, 'Return to the same entry offset');

  await page.locator('.tt-combine summary').press('Enter');
  const search = page.getByRole('searchbox', { name: 'Second timeline title' });
  await search.fill('zzzzm7dnomatch');
  await search.press('Enter');
  await page.getByText('No other timelines found.').waitFor();
  await search.fill('Along with the Gods');
  await search.press('Enter');
  const choice = page.locator('.tt-choice').filter({ hasText: 'Along with the Gods' });
  await measure('combined', combined, () => choice.press('Enter'));
  assert.equal(await ordering.inputValue(), 'story');
  assert.deepEqual(await page.locator('.tt-sources a').allTextContents(), ['Western Brothers', 'Along with the Gods']);
  const ids = await entryIds(page);
  assert.equal(new Set(ids).size, 5);
  await ordering.selectOption('release');
  await page.getByLabel('Hide optional entries').check();
  const ordered = await entryIds(page);
  assert.notDeepEqual(ordered, ids);
  await page.getByRole('button', { name: 'Copy view link' }).press('Enter');
  const url = await page.getByLabel('View link').inputValue();
  assert.equal(url, origin + '/timelines/western-brothers?with=along-with-the-gods&order=release&optional=hide');
  await page.getByRole('link', { name: 'Back to Timelines' }).click();
  await western.waitFor();
  assert.equal(page.url(), library);
  await page.close();

  const shared = await reader(browser, mobile);
  await shared.measure('shared', combined, () => shared.page.goto(url, { waitUntil: 'domcontentloaded' }), true);
  assert.deepEqual(await entryIds(shared.page), ordered);
  assert.equal(await shared.page.getByLabel('View by').inputValue(), 'release');
  assert.ok(await shared.page.getByLabel('Hide optional entries').isChecked());
  await shared.page.locator(combined).click();
  await shared.page.getByRole('button', { name: 'Back to Combined Timelines' }).waitFor();
  await shared.page.goBack();
  await shared.page.locator(combined + ':focus').waitFor();
  assert.equal(shared.page.url(), url);
  assert.deepEqual(await entryIds(shared.page), ordered);
  if (mobile) {
    await shared.page.goto(url + '&arc=zzzzm7dnomatch');
    await shared.page.getByText('No entries match this view.').waitFor();
    assert.deepEqual(await entryIds(shared.page), []);
    await shared.screenshot('empty-arc');
    await shared.page.getByRole('combobox', { name: 'Arc' }).selectOption('');
    await shared.page.locator(combined).waitFor();
    assert.deepEqual(await entryIds(shared.page), ordered);
  }
  await shared.page.close();
}

async function narrowReader(browser) {
  const pixar = origin + '/timelines/pixar-theory-timeline';
  const url = pixar + '?with=alien-predator-blade-runner-shared-universe&order=manual';
  const single = await reader(browser, true, 320);
  await single.measure('long', '.tt-stop:nth-child(48) h2 a',
    () => single.page.goto(pixar, { waitUntil: 'domcontentloaded' }), true);
  // Real missing artwork, without routing or replacing the public response.
  const fallback = single.page.locator('.tt-stop').filter({ has: single.page.locator('.tt-monogram') });
  const missing = await fallback.count();
  assert.ok(missing > 0, 'The fixture needs at least one entry without artwork');
  const first = fallback.first();
  const link = first.locator('h2 a');
  await link.focus();
  await single.visibleArtwork();
  assert.equal(await first.locator('.tt-monogram').innerText(), (await link.innerText())[0]);
  await single.screenshot('missing-artwork');
  await single.page.close();

  const { page, measure, screenshot, visibleArtwork } = await reader(browser, true, 320);
  await measure('long-combined', '.tt-stop:nth-child(79) h2 a',
    () => page.goto(url, { waitUntil: 'domcontentloaded' }), true);
  const title = page.getByRole('link', { name: /Quiet Eye - Elizabeth Shaw/ });
  const name = await title.innerText();
  assert.ok(name.length >= 50);
  for (const width of [412, 390, 375, 360, 320]) {
    await page.setViewportSize({ width, height: 680 });
    const fits = await page.evaluate(width => document.documentElement.scrollWidth <= width &&
      [...document.querySelectorAll('.tt-header, .tt-view, .tt-source, .tt-event, .tt-event h2')]
        .every(el => el.scrollWidth <= el.clientWidth + 1), width);
    assert.ok(fits, 'Long reader overflow at width ' + width);
  }
  await title.focus();
  await page.keyboard.press('Shift+Tab');
  assert.ok(await title.evaluate(el => document.activeElement !== el));
  await page.keyboard.press('Tab');
  assert.ok(await title.evaluate(el => el.matches(':focus-visible') && el.getClientRects().length > 1));
  await visibleArtwork();
  const before = (await title.boundingBox()).y;
  assert.ok(await page.evaluate(() => scrollY > innerHeight * 5));
  await screenshot('long-title');
  await page.keyboard.press('Enter');
  await page.locator('.tt-detail-article h1').waitFor();
  assert.ok((await page.locator('h1').innerText()).includes(name));
  await visibleArtwork();
  await screenshot('long-media');
  await page.getByRole('button', { name: 'Back to Combined Timelines' }).press('Enter');
  await title.waitFor();
  await visibleArtwork();
  assert.equal(page.url(), url);
  assert.ok(await title.evaluate(el => el.matches(':focus-visible')));
  assert.ok(Math.abs((await title.boundingBox()).y - before) <= 2, 'Return to the deep entry offset');
  await screenshot('long-return');
  console.log(JSON.stringify({ missing, combinedRows: (await entryIds(page)).length, titleLength: name.length }));
  await page.close();
}

async function recovery(browser) {
  const { page, screenshot } = await reader(browser, false);
  // Route only in this separate context. Interception disables the HTTP cache.
  const collection = url => /\/odata\.svc\/.*\/Timelines\/?$/i.test(url.pathname);
  await page.route(collection, route => route.abort('failed'));
  await page.goto(library);
  await page.getByRole('alert').waitFor();
  await screenshot('catalog-error');
  await page.unroute(collection);
  await page.getByRole('button', { name: 'Try Again' }).click();
  await page.locator(card).waitFor();
  const input = page.getByRole('searchbox', { name: 'Search all timeline titles' });
  await input.fill('zzzzm7dnomatch');
  await input.press('Enter');
  await page.getByRole('heading', { name: 'No timelines found' }).waitFor();
  assert.equal(await page.locator('.tt-card').count(), 0);
  await screenshot('no-matches');
  await page.close();
}

await mkdir(folder, { recursive: true });
const browser = await chromium.launch({ headless: true, executablePath: process.env.M0_CHROMIUM_EXECUTABLE_PATH ||
  path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright', 'chromium-1234', 'chrome-win64', 'chrome.exe') });
try {
  for (const mobile of [false, true]) await journey(browser, mobile);
  await narrowReader(browser);
  await recovery(browser);
  assert.deepEqual(problems, []);
  await writeFile(path.join(folder, 'measurements.json'), JSON.stringify({ origin, results }, null, 2) + '\n');
  console.log('Anonymous reader journeys passed without editor assets. Evidence in ' + folder);
} finally {
  await browser.close();
}
