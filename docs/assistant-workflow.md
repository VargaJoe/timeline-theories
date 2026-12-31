# Working with personal timelines

Use Node 22.21 or later. Follow [M1 connection and hosting](m1-native-api.md) for target discovery and an owner-issued, revocable JSON grant. Only use the designated repository, project and account. Keep the grant, task inputs, outputs and receipt directory private and outside Git. Save operations require the appropriate existing scopes. Film club creation needs content:read, timelines:write, entries:write and media:write. Include covers:write when supplying artwork.

```sh
node scripts/assistant.mjs config.json grant.json task.json private-receipts
```

The client verifies the target before using a grant. Supply one JSON task. It prints results to stdout and saved plan IDs to stderr. Pass the timeline link from the result to a fresh session with its own grant. Use occurrence IDs from inspect when editing a repeated work.

```json
{
  "action": "film-club",
  "privateParentVerified": true,
  "name": "weekend-screenings",
  "title": "Weekend screenings",
  "description": "Two perspectives on the same film.",
  "films": [{ "title": "Example film", "releaseDate": "2002-03-19" }],
  "sessions": [
    { "film": 0, "notes": "Watch the opening." },
    { "film": 0, "notes": "Revisit the opening after the ending." }
  ]
}
```

- Verify the parent’s inherited permissions with the site owner before setting privateParentVerified. IsVisible controls catalog inclusion only. New media follows the media library's own permissions. Do not put private notes into shared media. Verify anonymous list and direct-link access separately.
- Use one film definition per title and year. Session indexes start at zero. Ambiguous matches stop the task. For artwork, include a cover object with mimeType and bytesBase64 from an authorized image. Otherwise the list uses its existing automatic presentation.
- Use `{"action":"inspect","link":"https://localhost:8080/timelines/weekend-screenings"}` to read the current list. For `edit` include the link and either a complete `order` array of occurrence IDs, a `notes` object keyed by occurrence ID, or both. Inspect again before reporting the result.
- Use `{"action":"audit"}` for the readable catalog, including hidden items. Empty means no readable entries. For `describe` supply `lists` with only the authorized link and description pairs. Existing descriptions are preserved.
- The assistant discovers [direct SN Client edits](assistant-snclient.md) and saves a receipt key before writing. These edits use last-write-wins semantics. Long orders continue in bounded groups. Conditional description and cover fills check current values before writing. Path renames, larger non-delete batches and older servers can use saved plans. After interruption check the saved receipt and current items. For saved plans use [M1 recovery](m1-native-api.md). Keep the original credentials until all receipts are reconciled.

- Use `{"action":"delete","targetId":123,"type":"Timeline","path":"/Root/Content/timelines/Timelines/example"}` only with the exact ID, type and path of an authorized selection. This requests recycling on a supported site. Removing a timeline includes its entries. Referenced media stays in the library. Inspect the receipt and current project after a timeout.

## Local acceptance

Run `npm run local:check`, then `node scripts/m2-assistant-smoke.mjs --local-handlers` with the local stock fixtures and Chromium installed. M0_PLAYWRIGHT_MODULE_PATH and M0_CHROMIUM_EXECUTABLE_PATH override the local defaults. This exercises the current request and background handlers over loopback HTTPS with local Blobs and the live local CMS. Browser checks use the app at https://localhost:8080. Omitting the flag sends API traffic through the running local app as well. The smoke creates its own fixtures, reads a saved receipt, continues with a fresh grant, checks the mobile editor, deletes its own items and revokes both grants. Handler counts exclude browser traffic and SNAuth login. Cleanup has its own phase. The local timing includes the test harness and is unsuitable for production latency estimates.

## Reader links and publication

Open the timeline link and choose a view to share its order without saving changes. For an explicit publication request use `{"action":"publish","link":"https://localhost:8080/timelines/weekend-screenings"}`. The client checks anonymous access to the timeline, its visible occurrences, linked media and any stored binary timeline cover before enabling catalog inclusion. A private target requires the appropriate CMS permissions first. This operation never sets permissions. Verify the final link and artwork signed out, including any external or generated images. Removing the catalog listing leaves existing direct access unchanged. The local acceptance script grants read access only to its own disposable timeline as a separate fixture setup step.

## Catalog tools

Use `clone` with link, title and optional skipOptional. New entries share the original media, with independent positions and notes. The new copy starts unlisted under the target folder's permissions. It can reuse a URL cover. A binary timeline cover needs a separate artwork request. Inspect a partial copy before retrying.

Use `group` with link, entryIds and fields, for example `{"ArcGroup":"Origins","IsOptional":true}`. Use `organize` with link, tags (an array of strings) and related (an array of timeline links). Omit a collection to preserve it. Send an empty array to clear it. Existing unstructured tags are retained. Select rows in the editor to group entries. Use **Timeline details** to manage tags, links and covers. **More actions** includes independent copies, quality checks, portable JSON and ZIP transfers. Restoring JSON creates a new timeline. Preview ZIP changes before applying them to the current timeline.

The `catalog` action reports tags, inaccessible timeline references and missing custom covers across the caller's readable catalog. Inaccessible links can represent restricted content. Never remove them automatically. For an explicit `fill-covers` task provide only the selected lists with link, bytesBase64 and mimeType. Existing custom covers are skipped.

## Combined reader

Use `combine` with two single-timeline URLs in link and with. Choose order (manual, story or release) and optionally arc and hideOptional. The result includes a shareable reader URL and ordered source links for the matching occurrences. The viewer needs access to both timelines. Filtering leaves both source lists unchanged.

Release order uses saved positions when they are complete and unique across **both** lists. Otherwise the assistant loads dates in batches of up to 100 distinct media IDs before filtering. Repeat appearances keep their individual positions and notes.

## Data quality and portable copies

Use `quality` with a link for missing fields and possible duplicates. Review candidates before editing shared media. The `export` task with a link outputs self-contained JSON. Pass the parsed object as archive in a `restore` task using the target configuration and grant. This always creates new items and remaps local IDs. A restore can span several plans. On interruption inspect partial results before resuming.

The archive contains readable occurrences and application fields, including supported binary covers. It excludes CMS permissions, history, account progress and unrelated content. Verify complete access before using it as a migration source. Unmapped cross-list links, unavailable artwork and managed image sets require separate handling. Preserve the originals. The 64 MiB archive limit and 10 MiB per-image limit apply to the CLI and editor.

## Personal progress

Use My progress on a single timeline while signed in. Status and ratings belong to the current account and each individual occurrence. They are stored in the application's private Blobs store, separately from the public list and portable export. The panel suggests the next entry in the displayed order.

A delegated assistant needs content:read and progress:read. To save, also grant progress:write. Use `progress` with a link to read the account's summary. Include changes to update up to 100 occurrences, for example `[{"entryId":123,"status":"watched","rating":4}]`. Status can be watched, read or null. Ratings use 1–5. Null clears a value. The assistant's nextEntryId follows the saved editorial order. Lists support up to 10,000 occurrences.

## Integrated acceptance

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --extended` after rebuilding the local Docker app. The extended smoke adds grouping, a shortened copy, cross-list links, a combined reader, a portable restore to new IDs and personal progress. The browser and the isolated handler harness intentionally use separate local blob stores. Each checks account continuity within its own store.

The local HTTP counter includes plan previews, applies, job reads and verification. The repository counter groups HTTP requests dispatched to the local repository by method. See the [request breakdown and trace instructions](assistant-snclient.md). Read each line as cumulative. The fixture creation and cleanup phases are not normal editing work. Use the same input and isolate the stage when comparing runs. Mobile browser requests and fixture-only permission setup bypass these counters.

### Local timeline editor check

With the stock local SNAuth stack running, put a three-film example in the ignored file `temp/m7c-sample.json`. Use a JSON object with a `title` and a `films` array. Each film needs a `title`, an ISO `releaseDate` and a `jpeg` containing raw base64 JPEG data.

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --editor-sample`. This creates local test copies, signs in with the local editor account and checks the saved title, order, notes and repeated entry through the CMS. The ZIP preview is cancelled before import. The test removes its fixtures and leaves screenshots under `temp/m7c-screenshots/`. Keep sample content and captures out of Git.

### Review metadata and timeline quality

Run `quality` with a timeline `link` to see missing data, broken references and potential duplicate media. Several occurrences of the same media ID are intentional. The report counts them separately and checks each distinct work once.

1. For metadata, send `preview-metadata` with `mediaIds` (1–50). Optionally set `preferredSources` and `bookSources`. The film and series defaults include configured OMDb and TMDB plus TVmaze for series and Wikidata for films. Trakt only runs when selected. The default book source is Open Library. Google Books is optional. Lookup uses saved CMS identity fields and sends matching details to the selected services. Check the match, source links, image rights and notes before saving.
2. Pass the reviewed result as `preview` to `apply-metadata`. Remove unwanted rows from `changes` to approve a subset. This fills missing fields only. Media changes affect every timeline using these records. The agent needs `content:read`, `providers:read`, `metadata:write` and `media:write` for the whole workflow.
3. For entries, send `preview-maintenance` with the timeline `link` and one of the following `request` objects. Replace example IDs with IDs from the report.

```jsonl
{"kind":"bulk","entryIds":[11,12],"fields":{"Importance":"important","ArcGroup":"Origins"}}
{"kind":"repair","entryIds":[13],"targetId":21}
{"kind":"consolidate","sourceId":22,"targetId":21}
```

Pass the same `link` and the complete reviewed result as `preview` to `apply-maintenance` with `content:read` and `entries:write`. A changed selection requires a new preview. Consolidation redirects every occurrence of the chosen source on this timeline only. It preserves occurrence IDs, order, notes and both library records. A denied reference needs an access check first.

Run `node scripts/m7d-reader-smoke.mjs [origin]` for the anonymous Western Brothers reader check. It defaults to the public site, uses Chromium and saves timings and screenshots under `temp/m7d-screenshots/`. The timings describe one sample run.

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --catalog-sample` against the local stock SNAuth stack. This uses real public provider searches for Metropolis, Firefly and Foundation. It saves and reads back local test records and removes them afterwards. Browser captures go to `temp/m9-screenshots/`. Append `--agent-only` for a headless assistant round trip without the editor.

### Watch order scenarios

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --watch-order` on the same local stack. The built-in example creates unlisted lists, removes an unrelated entry while retaining its book, previews and fills TVmaze metadata, checks the uploaded cover byte for byte, and opens combined and crossover views with SNAuth. The combined sample uses synthetic release positions to exercise ordering. Block labels do not imply calculated broadcast dates. Browser captures stay in `temp/watch-order-screenshots/`.

To try a different sample, copy the shape of `example` in `scripts/lib/watch-order-sample.mjs` to `temp/watch-order.json` and append `--local-sample`. The first item needs season artwork and the last needs an episode summary on TVmaze. Optional `date` and `imdb` fields identify existing dates and series IDs. Only use public titles and identifiers suitable for provider lookup. Use two tracks and a shared arc. The sample never accepts repository targets.

The saved media lookup uses two SenseNet requests for public sources. One identifies the caller and one reads the exact media and library with the stock Edit action. If selected sources require keys from the repository, one additional query reads their configured paths together. The agent also reads a batch of current snapshots before a review and rechecks them before saving. These reads, cover downloads and saves are separate from the lookup. The editor can reuse the selected work from its current data quality report.

For TVmaze parts use `Show (2002) Season 1` or `Show (2002) S01E03` and the matching season or episode type. The year in the label identifies the series premiere. Confirm the matched part, attribution and image rights before using suggestions. Filling gaps preserves existing dates, including placeholders that require editorial correction.
