// Run from the repository root with Node 22 and the installed client dependencies.
// Anonymous diagnostic only. The app must use its configured, identity-bound SN Client.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const requireClient = createRequire(new URL('../client/package.json', import.meta.url))
const { Repository } = requireClient('@sensenet/client-core')
const repositoryUrl = 'https://plastice.sensenet.cloud'
const repository = new Repository({ repositoryUrl }, globalThis.fetch)
const timelines = '/Root/Content/timelines/Timelines'
const library = '/Root/Content/timelines/MediaLibrary'
const western = timelines + '/western-brothers'

async function read(label, path, oDataOptions, { samplePage = false } = {}) {
  const started = performance.now()
  const { d } = await repository.loadCollection({
    path,
    oDataOptions: { metadata: 'no', ...oDataOptions },
    requestInit: { signal: AbortSignal.timeout(20000), redirect: 'error' },
  })
  assert.ok(Array.isArray(d.results))
  console.log(label, d.results.length, 'rows in', Math.round(performance.now() - started), 'ms', 'count:', d.__count)
  // An incomplete page must never imply that the active image is missing.
  if (!samplePage && d.__count != null) {
    assert.ok(d.results.length >= Number(d.__count), 'Incomplete diagnostic sample. Page the remaining results.')
  }
  return d.results
}

// 1. W list, without knowing the timeline name. Select owners before their descendants.
// client-core 4.2.0 omits boolean false when serializing options. The nested
// image queries require an explicit false, even with an outer CQL switch.
// This JavaScript diagnostic isolates the workaround from typed app code.
const includeSystemFolders = { enableautofilters: 'false' }
const owners = '+InFolder:"' + timelines + '" +TypeIs:Timeline +Hidden:0 +IsVisible:true'
const order = ' .SORT:DisplayName .SORT:Id .TOP:6'
const page = '{{' + owners + " +DisplayName:'w*'" + order + '}}'
const roots = '+TypeIs:SystemFolder +ParentId:' + page
const sets = '+TypeIs:Folder +ParentId:{{' + roots + '}}'
const files = '+TypeIs:File +Name:"w800.webp" +ParentId:{{' + sets + '}}'
const cardFields = [
  'Id', 'Type', 'ParentId', 'Name', 'DisplayName', 'Description', 'SortOrder',
  'TimelineType', 'CreationDate', 'IsVisible', 'ModificationDate', 'Binary',
]
const cardStarted = performance.now()
const cards = await read('1. W', timelines, {
  ...includeSystemFolders,
  query: 'Id:' + page + ' OR (' + roots + ') OR (' + sets + ') OR (' + files + ')',
  select: cardFields, top: 60,
})

const owner = cards.find(row => row.Path === western && row.Type === 'Timeline' && row.IsVisible === true)
assert.ok(owner)
const root = cards.find(row => row.ParentId === owner.Id && row.Name === '(images)' && row.Type === 'SystemFolder')
assert.ok(root)
const active = JSON.parse(root.Description)
assert.equal(active.ownerId, owner.Id)
const set = cards.find(row => row.Type === 'Folder' && row.ParentId === root.Id &&
  row.Id === active.activeSetId && row.Name === active.generationId)
assert.ok(set)
// The diagnostic validates the existing published file. Do not copy this editor
// manifest into the visitor UI. Other sizes and legacy layouts are out of scope.
const { sealed, manifest } = JSON.parse(set.Description)
assert.ok(sealed && manifest.ownerId === owner.Id && manifest.generationId === set.Name)
const variant = manifest.variants.find(row => row.name === 'w800')
assert.ok(variant)
const file = cards.find(row => row.Type === 'File' && row.ParentId === set.Id &&
  row.Id === variant.id && row.Name === 'w800.webp')
assert.ok(file)
const src = new URL(file.Binary.__mediaresource.media_src, repositoryUrl)
assert.equal(src.origin, repositoryUrl)
assert.equal(Number(src.searchParams.get('nodeid')), file.Id)
const image = await repository.fetch(src.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(20000) })
assert.ok(image.ok)
const bytes = Buffer.from(await image.arrayBuffer())
console.log('W data + image:', Math.round(performance.now() - cardStarted), 'ms')
assert.equal(createHash('sha256').update(bytes).digest('hex'), variant.sha256)
console.log('Verified active w800 via SN Client:', bytes.length, 'bytes')

// 2. Compare the known subtree with the same four rows from the W list.
const subtree = await read('2. Western Brothers', western, {
  ...includeSystemFolders,
  query: 'TypeIs:Timeline OR TypeIs:SystemFolder OR TypeIs:Folder OR (TypeIs:File AND Name:"w800.webp")',
  select: cardFields, top: 60,
})
const ids = rows => rows.map(row => row.Id)
assert.deepEqual(ids(subtree).sort(), ids(cards.filter(row => row.Path === western || row.Path.startsWith(western + '/'))).sort())

// 3. Read the referenced media together with the entries.
const entries = await read('3. Entries', western, {
  query: '+TypeIs:TimelineEntry +Hidden:0',
  select: ['Id', 'Position', 'Name', 'DisplayName', 'MediaItem/Id', 'MediaItem/Name',
    'MediaItem/DisplayName', 'MediaItem/CoverImageBin', 'MediaItem/CoverImageUrl'],
  expand: ['MediaItem'], orderby: ['Position', 'Id'], top: 100,
})
assert.ok(entries.length && entries.every(row => row.MediaItem?.Id))

// 4–5. Verify the inner page against normal SN Client paging.
const pages = []
for (const skip of [0, 6]) {
  const options = { select: ['Id', 'Name', 'Type', 'ParentId'], orderby: ['DisplayName', 'Id'] }
  const ordinary = await read(skip ? '5. Page 2' : '4. Page 1', timelines, {
    ...options, query: owners, top: 6, skip,
  }, { samplePage: true })
  const nested = await read('   Inner page', timelines, {
    ...options, query: 'Id:{{' + owners + order + ' .SKIP:' + skip + '}}', top: 30,
  }, { samplePage: true })
  assert.deepEqual(ids(nested), ids(ordinary))
  assert.equal(ordinary.length, 6)
  pages.push(ids(ordinary))
}
assert.equal(new Set(pages.flat()).size, pages.flat().length)

// 6. Batch montage candidates using IDs from the actual first page.
assert.ok(pages[0].length && pages[0].every(Number.isSafeInteger))
const candidates = await read('6. Montage candidates', timelines, {
  query: '+TypeIs:TimelineEntry +Hidden:0 +ParentId:(' + pages[0].join(' ') + ')',
  select: ['Id', 'ParentId', 'Position', 'MediaItem/Id', 'MediaItem/CoverImageUrl', 'MediaItem/CoverImageBin'],
  expand: ['MediaItem'], orderby: ['ParentId', 'Position', 'Id'], top: 100,
})
assert.ok(candidates.length && candidates.every(row => pages[0].includes(row.ParentId) && row.MediaItem?.Id))
console.log('Expanded montage references:', candidates.filter(row => row.MediaItem?.Id).length)

// 7. Request only the fields needed by media cards.
const mediaCards = await read('7. Media list', library, {
  query: "+TypeIs:MediaItem +Hidden:0 +DisplayName:'a*'",
  select: ['Id', 'Name', 'DisplayName', 'Type', 'Title', 'Description', 'MediaType', 'Genre',
    'Year', 'CoverImageUrl', 'CoverImageBin'],
  orderby: ['DisplayName', 'Id'], top: 6,
}, { samplePage: true })
assert.equal(mediaCards.length, 6)

// 8. Resolve the name and the displayed fields in one call.
const name = 'they-call-me-trinity-(1970)'
const media = await read('8. Media detail', library, {
  query: '+Name:' + JSON.stringify(name) + ' +(TypeIs:MediaItem OR TypeIs:BookMediaItem)',
  select: ['Id', 'Type', 'Name', 'DisplayName', 'CoverImageBin', 'Title', 'Description', 'Genre', 'ModificationDate'],
  top: 2,
})
assert.equal(media.length, 1)
assert.equal(media[0].Name, name)
