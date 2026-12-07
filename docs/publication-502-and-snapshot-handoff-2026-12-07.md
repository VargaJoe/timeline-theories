# Publication root race, saved job outcomes and snapshot reads — 2026-12-07

Follow-up after PR76: the later native POST500 is now reproduced with the
production ECM naming expression. See the [space-path compatibility handoff](sensenet-space-path-publication-2026-12-07.md)
for the exact exception and historical SnAuth proof. The global naming override
was subsequently rejected; the accepted follow-up is [strict legacy name normalization](strict-content-name-migration.md).
This document records the earlier root-race/job-transport/snapshot change's scope.

This change fixes a reproduced concurrent image-root creation failure,
job-result transport and snapshot read amplification.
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

The original M0 packages are7.8.2-alpha.6 and omit a GUID insert/read path present
in production. A separate local image built from SenseNet commit
`c56c0d6a8c62bcf3d39421387c74d92316b4bcdf` exercises that path against a private
SQL/App_Data/app-journal clone. Services7.8.2, GUID fields and new inserts were
verified. The same five-account matrix and parallel editor/admin drafts pass;
new User, Folder, Timeline, SystemFolder and generation rows have nonzero GUIDs.
Two fresh OIDC users also complete real preview generation, three uploads,
seal/plan/apply and exact active-image byte readback on this newer backend.
Its own cleanup returns3056→3018 and removes its temporary users, grants,
membership and ACEs. The original repository/app were then restored with their
original image, mounts, unchanged database row counts and app-journal hash;
`npm run local:check` passes. Private clone databases/indexes/backups remain
stopped/preserved as diagnostic evidence, separate from the original runtime.
This narrows the local/runtime gap; exact production binary equality remains
unestablished and it does not identify the production500 cause.

## Implemented behavior

- Concurrent creation of the fixed `(images)` root can return native HTTP403
  with `NodeAlreadyExistsException`, even when the caller can read the winning
  root. The previous code rejected every403 and left the draft uncertain.
  An exact native POST duplicate exception now permits a same-caller read of
  the canonical root. Its protocol/project/owner/type/path binding and current
  owner Save/root AddNew still have to pass before creating the generation.
  The rejected root POST is never retried; the winning selection is untouched.
  Ordinary access denials,401, unknown500 and transport uncertainty stay errors.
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

- Morning multi-account reproduction: Admin1, existing Editor1159, Reader1160,
  new ordinary Editor16245 and new non-builtin Administrator16246. Every writer
  creates a seven-source draft; Reader403 precedes native writes. Three actual
  OIDC sessions in separate Chromium processes also return201, including a new
  session for the same editor. This does not reproduce the production POST500.
- Full actual OIDC browser publication passes for the new ordinary editor and
  non-builtin Administrator: seven restored source bytes, real canvas generation
  of400/800/1200 variants, draft/upload/seal/plan/apply, active-generation re-read,
  three authorized binary reads and clear account recovery state.0 HasPermission.
  The ordinary test account required local-only read access on the project root
  for the frontend compound permission query. Earlier preflight failures are
  retained; they preceded mutation and are not the production POST500.
  Fresh read-only browser sessions then render all seven published fan cards.
  Reviewed cleanup removes71 nodes under23 own UUID roots, five delegated
  grants, two temporary users/their OU and only their temporary ACEs/membership:
  3089→3018, original seven image hashes unchanged, pending0/writer released.
- A controlled real interleaving holds delivery of B's actual GET404 until A
  creates the canonical root; B's actual native POST then returns403 duplicate.
  Old Docker code fails uncertain; fixed Docker code creates B's generation.
  No response/error is fabricated. Winner Description/selection, owner version
  and original image bytes stay unchanged. Actual gateway parallel A/B drafts
  and a subsequent same-owner draft also pass. The original failed B attempt
  was closed with its exact account/key and explicit stopped evidence,0 writes.
- The updated Docker suite passes678/678, production build and scoped lint.
  Independent review of the403 change has no open P0/P1/P2 findings.
  A clean second678/678 run mounts only tests read-only; it avoids the earlier
  harness archive extraction warnings for unrelated deployment files. The two
  changed source/test hashes in that run match the committed workspace.
- Earlier transport/snapshot validation:669/669 Docker tests, production
  TypeScript/Vite build and scoped ESLint.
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
`job-poll-resilience-2026-12-07/`. Multi-account evidence is under
`deployment/.local/post500-multiuser-2026-12-07/`; the real before/after race
reports are `controlled-race-failure.json` and `controlled-race-success.json`.
The original uncertain B has a separate `race-recovery.json` receipt.
GUID-parity runtime, insert readback and original-runtime restoration evidence
are under `deployment/.local/post500-parity-runtime-2026-12-07/`. The first
Windows-bind index startup failure and subsequent native-Linux-volume success
are retained separately; neither is the production publication500.
Preserve the failed browser report alongside
the successful API continuation; neither alone proves a production POST500 fix.

## Rövid helyi kézi ellenőrzés

1. `npm run local:up`, majd `npm run local:check` a projekt `.env` beállításaival.
2. Saját M0 timeline-on editorral: Generate preview → Publish. A három variáns
   jelenjen meg; újranyitás után ugyanaz a generáció maradjon aktív.
3. Két külön accounttal ugyanazon új timeline-on: a képmappa egyidejű
   létrehozása ne hagyjon403-as bizonytalan draftot. Aktiváláskor az időközbeni
   módosítás kérhet friss előnézetet; a másik user önálló draftja ne tiltson.
4. Saját mentési hiba esetén Retry publication az eredeti próbálkozást ellenőrizze.
   Új kulccsal vagy más account mentésének lezárásával ne kerülje meg a bizonytalanságot.
5. A publikált borító megjelenése, a forrásképek és a másik account mentése maradjon
   változatlan. Az éles500 lezárásához előbb a fenti natív hibainformáció szükséges.
