# Direct assistant edits

`scripts/list-assistant.mjs` discovers `edits` in the site's capabilities. For ordinary writes it sends one synchronous `POST /api/v1/edits` with the original application binding headers, scoped bearer grant, a fresh UUID as `Idempotency-Key` and a JSON body. An example order for three entries is shown below.

```json
{"commands":[{"action":"order","timelineId":10,"ids":[11,13,12]}]}
```

The OpenAPI `Edit` schema describes create, update, cover, order, delete, fill-description, fill-cover and fill-metadata. The server requires content:read, the target's write scope and covers:write for artwork. It verifies the bound identity once per request and checks that the grant remains active before each write. SN Client uses that caller's credential. SenseNet enforces content permissions and schema rules. Use this workflow for a single editor who can see all entries. A reorder covers the caller-readable occurrences. Invisible siblings remain outside that view. Ordering uses the occurrence ID even when two entries reference the same film.

- Creates use the configured folders or a checked timeline parent. One query verifies distinct media references across the batch. Entry lists use one projected collection with MediaItem expanded per page.
- Send order alone with all occurrence IDs, up to 5,000. The server projects current positions and patches only changed rows in groups of four. It stops after 50 changes per invocation. A confirmed response with positive `remaining` has no completed command yet. Send the same complete order with a new UUID. The assistant does this automatically when `edits.orderBatches` is available. The final receipt contains the timeline ID. A sparse swap uses one invocation regardless of list length.
- For `fill-description`, supply `targetId` and `description`. For `fill-cover`, supply `targetId`, `mimeType` and `bytesBase64`. Both target timelines. The server reads current fields before writing. It refuses to overwrite an existing description, external cover, binary or selected image set, or to proceed with ambiguous metadata. These checks and the writes are separate CMS operations. Use a single editor.
- With `edits.fillMetadata`, `fill-metadata` takes a media target ID and a reviewed proposal with fields and sources. It requires media and metadata write scopes. The SN Client reads the proposed fields, checks any cover selection and patches missing values. Existing values prevent the write. Binary transfers use saved plans.
- With `edits.reviewedEntries`, maintenance updates carry each entry's reviewed `expectedRevision`. The gateway checks the selected entries in one projected SN Client query before dispatching changes. This is a preflight check for a single editor. It does not lock the CMS. Ordinary updates continue to use the standard single-editor path.
- Send `delete` in a separate batch with each selected item's `targetId`, `type` and `path`. Use the exact values read from the project. SN Client submits `DeleteBatch` with `permanent: false`. The assistant groups same-type selections into requests of at most five targets with independent receipts to limit the time spent in one CMS call. Mixed types stay together to detect parent and child overlap. Use a repository with the Trash enabled. A timeline requires both timeline and entry write scopes. Managed artwork requires cover scope. The server checks its caller-visible subtree against the configured read-only inventory when available. Media deletion requires the project's verified inventory to establish absence of references, including private timelines. Remove occurrences first. A blocked or unsupported recycle request never falls back to saved-plan deletion.
- The endpoint accepts up to 50 commands and 4 MiB of JSON. The bundled assistant splits conditional fills into separately receipted groups. It uses saved plans for path renames, oversized individual covers, larger create or update batches and unsupported operations such as fills on older servers. It never switches protocols after a failed dispatch.
- Batches can partially succeed. The client saves the UUID before sending. With the original grant, send an empty JSON object and the same key to check the result, or run the command below for receipts marked `edits: true`. The receipt's `planId` is the UUID for compatibility with the assistant file format. Use the same key only for the same input. A partial response (207) reports fully completed commands. A failed order may already have changed individual positions. If no result is confirmed (409), inspect the list before further action. Never start creation again blindly.

```sh
node scripts/m1-client.mjs edit-receipt --config config.json --token-file grant.json --key UUID
```

## Local stock SenseNet measurement

The same SNAuth scenario created a six-session film club with five distinct films, one existing film and one uploaded cover. It then obtained a fresh grant, inspected the list, swapped two entries and changed one note. Counts below include HTTP requests from the application handlers to the repository. Fixture setup, separate permission setup, browser requests, sign-in and deletion are outside these intervals.

| Creation phase | Saved plans | SN Client |
| --- | ---: | ---: |
| Five media searches | 13 | 13 |
| Four new films | 147 | 5 |
| Timeline | 80 | 2 |
| Cover including preparation | 67 | 3 |
| Six entries | 383 | 9 |
| Timeline and entries readback | 17 | 8 |
| Same-key receipt check | 10 | 1 |
| Visitor checks | 2 | 2 |
| **Total** | **719** | **43** |

| Continuation phase | Saved plans | SN Client |
| --- | ---: | ---: |
| Grant issuance | 2 | 2 |
| Initial inspection and editor lookup | 34 | 16 |
| Order including job results where applicable | 178 | 5 |
| Intermediate entry read | 12 | 0 |
| Note | 64 | 4 |
| Final entry and cover checks | 17 | 8 |
| **Total** | **307** | **35** |

The saved-plan measurements included 166 and 78 GetCurrentUser calls, 152 and 38 image folder probes, 39 and 19 binary HEADs, 18 and 6 calls each to GetPermissions and GetAllowedUsers, and 14 and 4 GetSchema calls. The old order applied six PATCH requests. The direct swap sends GetCurrentUser, one timeline GET, one typed entry collection GET including Position, and two PATCH requests. The note adds one separate PATCH. Creating just the timeline sends GetCurrentUser and a POST under Timelines.

## Long orders, conditional fills and recycling

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --bulk --measure-only` for a disposable 52-entry list referencing five films. The trial reverses the order, swaps two items, fills missing data, preserves existing data, attempts to recycle a referenced film and then recycles the list. The post-check reads each former ID separately to verify that it left the project, and checks all five films. Those verification requests are separate from the delete call. Use `--extended` in place of `--measure-only` to include the browser and portable-copy checks.

### Measured direct calls

The local 52-entry run with a configured inventory produced these counts. Each row covers the direct edit handler, excluding link resolution, client readback and test assertions. Absolute duration depends on CMS and SQL load.

| Action | GET | PATCH | POST |
| --- | ---: | ---: | ---: |
| Reverse all positions in two invocations | 6 | 52 | 0 |
| Swap two positions | 3 | 2 | 0 |
| Fill one description | 2 | 1 | 0 |
| Fill one binary cover | 4 | 0 | 1 |
| Reject recycling a referenced film | 3 | 0 | 0 |
| Recycle the timeline with its 52 entries | 4 | 0 | 1 |

A timeline deletion reads the identity and selected targets, then compares the visible subtree and inventory. The single POST calls the SDK's DeleteBatch action. If media has no references, the existing inventory verification runs before accepting that negative result. Selected image storage can require additional reads.

## Reproduce

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --measure-only` with the [local prerequisites](assistant-workflow.md#local-acceptance). The smoke also checks cover data, repeated media, order, notes, receipt replay and anonymous access. Use `--extended` instead for the browser and catalog checks.

The output includes the fixture prefix and cumulative counters. Subtract adjacent cumulative totals and use the inclusive call range between checkpoints. Each run writes private local files in `deployment/.local/stock/<prefix>/`. The handler log `requests.jsonl` contains elapsed milliseconds, route and status. The repository log contains the method, path and selected query parameters, without bodies or headers. Treat names, paths and search strings as private. For example, when the setup counter ends at 5 and creation ends at 19, run the following command.

```sh
node scripts/assistant-trace.mjs deployment/.local/stock/<prefix>/repository.jsonl 6 19
```

The command prints the totals and a temporary CSV path. Each row groups identical requests within one application call, preserving query pair order with normalized URL encoding. These local timings include test harness overhead. Production latency depends on the deployed runtime and CMS.
