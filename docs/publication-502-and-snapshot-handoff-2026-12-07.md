# Saved job outcomes and snapshot reads — 2026-12-07

This change fixes job-result transport and reduces snapshot read amplification.
It does **not** establish or fix the native production POST500 cause. Do not use
this PR as evidence that the reported production publication now succeeds.

## Production diagnosis

The published baseline was develop `24f48bf1`, Netlify deploy
`6b15e9433585013ac827b018`. Saved job
`0f66b430-802d-4c08-b2f9-cfd2fc4d2a6c` belongs to backend identity 1154,
owner 4844, operation `f104f658-7562-4ee1-a449-789da70ef8d4`, request
`c8b3f130-6bd1-4cc3-81ce-6ea9b1914b95`. It completed at
2026-12-06T23:06:18.029Z with repository HTTP 500/POST/unclassified and
`uncertain:true`. This is a new seven-source generation, not the historical
Admin1 attempt. The gateway's opaque HTTP502 concealed its saved recovery IDs.

Current read-only native checks confirm identity 1154 has owner Open/Save/AddNew;
the SystemFolder CTD is readable and uses the stock SystemFolder handler.
Numeric addressing and plain JSON creation are supported by the inspected
native implementation. The exact storage/generation payload succeeds on local
stock Folder fixtures with inherited child-type restrictions and editor rights.
These observations do not explain the production failure.

The original native exception/message and exact POST stage were not retained.
The next required evidence is the SenseNet server-side error for this time range
(23:05:41–23:06:18Z), owner 4844 and caller 1154. No production publication,
replay, recovery, ACL change or journal reset was performed in this investigation.

## Implemented behavior

- Owned job GETs opt into `application/vnd.timeline.job-result.v1+json`.
  HTTP200 transports a bounded envelope; clients restore the original status,
  headers and exact bytes before error/receipt/download handling. Authorization
  still precedes access to the saved result. Legacy callers retain legacy HTTP.
- Opaque gateway/network job-read failures get at most four additional GETs.
  Original credentials, job ID, deadline and cancellation remain bound. Native
  terminal errors are terminal; publishing POSTs are never automatically replayed.
- A snapshot is an authorized field/image descriptor plus a revision hash used
  to reject stale writes. It is not a copy of image files or a history backup.
  Snapshot batches now load owner rows in one query, fall back to exact GETs on
  missing/unsupported/denied query results, and retain the same projection/hash.
  Canonical/legacy image-root reads run in parallel with canonical precedence.
  Eight complete snapshot workers share a 16-GET/HEAD limit per invocation.
  No settled cache, content polling, refocus refresh or HasPermission was added.

## Validation and limits

- Docker: 669/669 automated tests; production TypeScript/Vite build; scoped ESLint.
  Six running app source hashes match the reviewed workspace.
- Real local M0: 31 media snapshots, 115→85 HTTP requests, identical complete values
  and revisions. See-allow/Open-deny content returns403 for exact, mixed batch and
  raw query, without protected fields. Original image hashes unchanged; 3018→3018.
- Controlled 120ms RTT prototype: 1610→910ms. Local warm timing varied, including
  280→323ms. Production anonymous direct-read ABBA samples were old 5486/2389ms
  (124 requests), new 2833/3449ms (94 requests). This proves 30 fewer requests;
  it does not establish a stable full-page or Netlify latency improvement.
- Final real Docker browser run: all six checks passed, including original
  stopped-request recovery and publication before/after recovery. Eighteen
  injected opaque job GET502s were retried; nine saved outcomes included the
  intentional terminal 409 conflict without turning it into success. Cleanup
  restored 3018→3018 and observed 0 HasPermission.
  The expanded two-account browser run stopped at a blank page after the second
  OIDC login; it is not reported as a passing end-to-end run. Its exact own stopped
  fixture was subsequently recovered through the owner-session API.
- Real API: another account uploaded/sealed/activated three 400/800/1200 variants
  on the same owner while the original pending writer remained held. The original
  account used its exact stopped request/key through a different backend
  credential to abandon its own attempt with 0 repository writes, preserving the
  foreign active generation. Scoped grants cannot use owner-session recovery.
  Own fixtures cleaned 3018→3018; original image SHA unchanged; test grants revoked.
- Independent transport review found two P2 issues (first direct GET and streamed
  timeouts); both were fixed with 15 regression tests. Parent review checked
  snapshot ACL fallback, canonical error priority, draining and write-guard timing.

Local evidence is ignored under `deployment/.local/cover-publication-recovery/`,
`snapshot-critical-path-2026-12-07/`, `storage-post500-2026-12-07/` and
`job-poll-resilience-2026-12-07/`. Preserve the failed browser report alongside
the successful API continuation; neither alone proves a production POST500 fix.

## Rövid helyi kézi ellenőrzés

1. `npm run local:up`, majd `npm run local:check` a projekt `.env` beállításaival.
2. Saját M0 timeline-on editorral: Generate preview → Publish. A három variáns
   jelenjen meg; újranyitás után ugyanaz a generáció maradjon aktív.
3. Saját mentési hiba esetén Retry publication az eredeti próbálkozást ellenőrizze.
   Új kulccsal vagy más account mentésének lezárásával ne kerülje meg a bizonytalanságot.
4. A publikált borító megjelenése, a forrásképek és a másik account mentése maradjon
   változatlan. Az éles500 lezárásához előbb a fenti natív hibainformáció szükséges.
