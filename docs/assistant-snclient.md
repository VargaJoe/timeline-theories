# Direct assistant edits

`scripts/list-assistant.mjs` discovers `edits` in the site's capabilities. For ordinary writes it sends one synchronous `POST /api/v1/edits` with the original application binding headers, scoped bearer grant, a fresh UUID as `Idempotency-Key` and a JSON body. An example order for three entries is shown below.

```json
{"commands":[{"action":"order","timelineId":10,"ids":[11,13,12]}]}
```

The OpenAPI `Edit` schema describes create, update, cover and order. The server requires content:read, the target's write scope and covers:write for artwork. It verifies the bound identity once per request and checks that the grant remains active before each write. SN Client uses that caller's credential. SenseNet enforces content permissions and schema rules. Use this workflow for a single editor who can see all entries. A reorder covers the caller-readable occurrences. Invisible siblings remain outside that view. Ordering uses the occurrence ID even when two entries reference the same film.

- Creates use the configured folders or a checked timeline parent. One query verifies distinct media references across the batch. Entry lists use one projected collection with MediaItem expanded per page.
- Send order alone. The server loads current positions and updates only changed rows. Send field changes separately. These immediate edits use last-write-wins semantics without an expected revision.
- The endpoint accepts at most 50 writes, 5,000 IDs in an order and 4 MiB of JSON. The bundled assistant conservatively selects saved plans for orders longer than 50, larger commands, conditional fills, path changes, deletion and operations outside this schema. It also uses plans on older servers. It never switches protocols after a failed dispatch.
- Batches are sequential and can partially succeed. The client saves the UUID before sending. With the original grant, send an empty JSON object and the same key to check the result, or run the command below for receipts marked `edits: true`. The receipt's `planId` is the UUID for compatibility with the assistant file format. Use the same key only for the same input. A partial response (207) reports fully completed commands. A failed order may already have changed individual positions. If no result is confirmed (409), inspect the list before further action. Never start creation again blindly.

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

## Reproduce

Run `node scripts/m2-assistant-smoke.mjs --local-handlers --measure-only` with the [local prerequisites](assistant-workflow.md#local-acceptance). The smoke also checks cover data, repeated media, order, notes, receipt replay and anonymous access. Use `--extended` instead for the browser and catalog checks.

The output includes the fixture prefix and cumulative counters. Subtract adjacent cumulative totals and use the inclusive call range between checkpoints. Each run writes private local files in `deployment/.local/stock/<prefix>/`. The handler log `requests.jsonl` contains elapsed milliseconds, route and status. The repository log contains the method, path and selected query parameters, without bodies or headers. Treat names, paths and search strings as private. For example, when the setup counter ends at 5 and creation ends at 19, run the following command.

```sh
node scripts/assistant-trace.mjs deployment/.local/stock/<prefix>/repository.jsonl 6 19
```

The command prints the totals and a temporary CSV path. Each row groups identical requests within one application call, preserving query pair order with normalized URL encoding. These local timings include test harness overhead. Production latency depends on the deployed runtime and CMS.
