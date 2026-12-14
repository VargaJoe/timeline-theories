# Recovering an old cover publication

The December 6 follow-up separates additive draft generations from the active
selection. A foreign unfinished draft no longer reserves canonical publication
on the same timeline; that account alone retains its original recovery task.
See [draft isolation and snapshot reads](cover-draft-isolation.md) for the current
model, compatibility boundaries and verification commands. Earlier acceptance
sections below describe the behavior at their recorded revision.

An unfinished repository write fences only overlapping resources. Independent
targets remain writable, whether the same account or another account edits them.
The earlier implementation used a project-wide pending fence and held writer;
the PR72 follow-up replaces both with identity-independent conflict scopes.
Retrying a rejected conflicting job cannot finish the older operation, and its
failure must not be presented as that job's own uncertain native dispatch.

The production report on 2026-11-16 was traced, read-only, to the unfinished
2026-11-07 Eastrail draft. Deploying new code preserves that journal; deployment
alone does not resolve the pending native outcome.

## Resume a saved cover

1. Sign in with the original backend account and open **Edit Timeline → List cover**.
2. Choose **Resume saved cover** next to the saved draft. The editor checks
   current access, the original recipe, saved receipts and native files. It
   builds a preview and shows how many sizes are already saved.
3. Check the preview and choose **Continue publication**. The editor uploads
   only missing sizes under the original generation, seals the set and applies
   the selection with the saved owner revision. An interrupted upload in an
   open editor gets one immediate verification attempt after a lost reply.
4. **Delete unused copies** applies only to inactive, sealed sets. Deleting a
   draft requires a separate explicit confirmation and removes its files.

`POST /api/v1/images/resume` accepts the owner, set and generation IDs. The server
requires a current owner session, covers:write, the same backend identity and
current edit access. It checks ordered source IDs, caller and public access,
the exact original operation keys and stored binary hashes. It can reconcile
a pending upload from a released writer. It never submits image bytes or
attests that a writer stopped. The browser verifies the original source hashes
again. A new encoder may produce different bytes even for identical posters,
so the original verified receipt supplies the metadata for each retained size.

New generations have a private index of operation and request IDs per account,
owner and generation. An older draft requires a complete legacy search of up
to 200 writer registrations. A successful legacy resume saves the verified
references together before the next upload. If the history is incomplete,
keep the draft and use the original session or exact operation references.
Do not infer ownership from a visible folder alone.

## Check an unconfirmed request

1. Open **Recover an unfinished publication** and click **Check my unfinished
   publications**. The check is explicit and can find operations on another
   timeline. Choose the original request and click **Check original saved outcome**.
2. If a writer is held, an operator must verify that the exact original
   invocation stopped. A timeout, old timestamp or registration cannot prove
   this. Only then confirm the checkbox and choose **Recover stopped request**.
3. After confirmation, resume the saved draft on its original item. **Close
   original failed attempt** is a separate choice for abandoning an
   unconfirmed stopped operation. Existing files are preserved. A terminal
   failure before an upload saved a file requires a fresh preview.

`GET /api/v1/images/recovery/pending` is a no-store metadata check for a
current backend owner session with covers:write. Delegated credentials are
rejected. It lists only that account's pending draft creation and variant
operations after current owner Save and any required source checks. It verifies
payload and manifest hashes and the exact generationId:draft or generationId:wN
key. It never guesses missing request references or releases a writer.

`POST /api/v1/images/recovery` reconciles the original operation and key with
zero SenseNet writes. A successful receipt wins over abandonment. Other pending
actions and custom keys still require their original saved plan or key.

## What actually conflicts

Both active invocations and unresolved journal intents use the same resource
model, independent of user, session and idempotency key. Shared reads and different
sibling additions can coexist. An exclusive write conflicts with another read or
write of that resource. The scopes include content revisions, ancestor deletion
and rename, exact sibling names, timeline membership/order, media references,
image root initialization, generation mutations and source image reads.

Different image generations under canonical storage can be prepared independently,
including while another account's older draft remains uncertain. Fixed-name root
creation is create-only and safely shares a validated concurrent winner. Different variants within
one generation are serialized because variant membership/count and sealing are
shared invariants. Activation validates source versions and reserves the active
selection separately. Deleting or renaming an ancestor conflicts with descendants.

The writer record is a single strongly read CAS index of multiple owners. Each
owner retains its immutable request/identity/nonce/scope while independent owners
enter or leave. An ETag change caused by an independent writer does not revoke a
current owner. Release removes only the exact invocation. Preparing a journal row
checks intersections again inside the pending CAS; a race after admission cannot
dispatch an overlapping write. The actual before-state scope must also fit inside
the admitted scope before dispatch.

While scoped owners are held, the legacy top-level `owner` slot stays `null`.
Only the scoped owner map identifies them. This compatibility fence prevents an
already running older stop handler from overwriting the whole index to release
one invocation; old pre-read CAS attempts also lose on the changed ETag. The last
released owner remains a tombstone only when no active owner remains.

Old payloads, hashes, keys, receipts and pending before-states are preserved.
Legacy scopes are derived from captured rows, plan steps or bound image-job
metadata. A legacy image setup/deletion lacking generation evidence conservatively
fences that owner's image resources. Truly malformed/unverifiable state stays
closed; a malformed held record is never treated as released. No expiry, timer,
new key, implicit abandonment or automatic replay is used. Recovery remains
original-identity/current-ACL bound, even though conflict detection is independent
of identity. An unresolved write on the same affected content may therefore still
need its original recovery; unrelated work continues.

Exact stop confirmation is persisted before releasing an original writer. If the
release acknowledgement is lost while another writer remains active, a renewed
original session can retry that exact confirmation without borrowing the other
writer's authority or releasing its resources. Persistence failure or subsequent
context revocation leaves the original writer held.

## Account and access when discovery is empty

The shared pending fence can belong to a different backend account. Current
edit access does not make that account's draft yours. The December 5 read-only
investigation correlated the older pending draft and its immutable request
registration with one account, while the newly rejected job belonged to another.
Exact private references are retained in the ignored local evidence and project
memory, rather than published in this document. The previously abandoned attempt
was a third, already terminal operation.

Discovery returns the **current authenticated backend account** plus
`pendingState`: `clear` when that account has no pending work,
`recoverable` when authorized own drafts are available, or `unavailable` when its
own pending work cannot be offered with current access. Foreign drafts do not
change this availability and never disclose identities, owners or operation references.
The browser retains this envelope instead of discarding it when unwrapping
`data`. Resolving one attempt asks for an explicit recheck; it does not claim that
all own pending work is resolved. No automatic discovery or content polling is added.

Use the original backend account with current owner Save access. A new OIDC
session for that same identity can recover its earlier session's original key;
another account cannot, even if it can edit the item. Missing current Save access
also remains a denial. Operator-confirmed stop evidence for the **exact original
request** is still mandatory before abandonment. Neither an old registration nor
a later released writer proves that the original invocation stopped.

## Storage setup and bounded diagnostics

Creating the stock `(images)` SystemFolder no longer PATCHes the owner's
`AllowedChildTypes`. SenseNet's special SystemFolder does not require expansion
of its parent's ordinary child types; see the
[SenseNet allowed-child-types contract](https://docs.sensenet.com/concepts/content-management/06-allowed-childtypes/).
Caller AddNew and the SystemFolder CTD remain checked. Folder/File child settings
are assigned only to the new managed root. Owner content and original-image
hashes are checked before creation. Canonical and legacy root discovery now work
independently of the parent's allowed-type field, with at most two absent-root
GETs per snapshot and no HasPermission requests. Denial or a canonical collision
never falls through to a legacy root. Original images and existing managed roots
remain in SenseNet.

Repository rejections retain only upstream HTTP status, request method and a
fixed allowlist of exception names under `error.details.repository`. Unknown
names become `unclassified`; native messages, arbitrary response bodies, headers,
URLs and credentials are excluded. This metadata survives uncertain image results
and job errors. Existing status mapping and uncertain-write recovery boundaries
remain unchanged. Historical records that discarded these fields cannot establish
the original upstream rejection, and removing the redundant setup write alone
does not prove a specific historical production error.

## Correct handling of the rejected new publication

The journal adds `blockedBeforeWrite: true` only after proving that the single
current operation has neither a saved intent nor a terminal receipt. The job
runner does not substitute the rejected job's operation/request references for
the old blocker. Matching references to an earlier held invocation stay intact.

The editor discards the rejected preview/intent, allows selection changes, and
does not offer recovery for that rejected current step. Already confirmed native
copies remain untouched. Missing/uncertain proof retains the existing cautious
same-key recovery behavior; an ordinary 409 does not unlock an uncertain upload.

## Verification

The local app runs only through `compose.local.yaml`, with private settings in
the ignored `.env` and persistent local Blobs state.

```powershell
docker compose -f compose.local.yaml up -d --build
node scripts/m0-pending-image-recovery-smoke.cjs
```

The smoke test creates UUID-owned local SenseNet fixtures and **seeds a synthetic
stopped old-session journal** through the real Store/Coordinator CAS API inside
the existing local Docker runtime. It does not fabricate a production receipt
or edit live journal files. It checks another timeline's successful independent
publication while the original intent remains unchanged, rejection/unlocked
selection on the conflicting timeline, explicit discovery from a renewed real OIDC session, original-key
reconciliation/closure, then a real fresh publication of three native variants.
The original binary hash and initial/final repository counts are checked.
Uncertain own state is preserved on failure. This proves the local recovery/UI
flow, not an interrupted cloud commit or production stop evidence.

An earlier successful run is recorded in the ignored project-local report
`deployment/.local/pending-image-recovery/81c86292-3a3f-4dff-8195-6101e5de190b/report.json`:
three acceptance checks passed, zero browser `HasPermission` requests, original
preserved, 3018 → 3018 records. The full Docker suite passed 469/469 tests; Docker
lint and `build:m0` passed. Review findings in terminal-failure wording and stale
outer errors after successful recovery were fixed and verified in this run.
Screenshots sit beside the report. Production was inspected read-only and its
old pending draft has **not** been closed by this development task.

Focused automated regressions cover foreign/old pending state, unchanged fences,
immutable rejected-job retries, original held-request provenance, discovery
authorization/privacy/bounds, malformed discovery data, no automatic queries,
exact-key retries after a lost response, and invalidating stop confirmation when
the request reference changes. `node-forge` is an explicit pinned dev dependency
for the existing HTTPS integration test certificate fixture; clean Docker
installs no longer depend on an undeclared host installation.

## December 5 account-bound acceptance

```powershell
docker compose -f compose.local.yaml up -d --build
node scripts/m0-pending-image-recovery-smoke.cjs --account-bound-recovery
```

All six real local Docker/OIDC/SenseNet checks passed in
`deployment/.local/pending-image-recovery/c4942150-afcc-4030-897a-01c33ac0f5c7/report.json`:
foreign-account isolation even with owner Save, recovery from a genuinely renewed
credential for the original identity, current Save revocation, rejection of a new
publication before writing, exact registered-request closure, then a fresh
three-variant publication under a parent whose ordinary children remain restricted
to TimelineEntry. Owner fields/settings/version and the original binary hash were
unchanged. Browser HasPermission requests: zero; server adapter contains no
HasPermission action. Only this run's UUID fixtures were removed, with repository
count 3018 → 3018. Screenshots of the unavailable account and published state were
visually inspected. The stopped pending intent is explicitly synthetic local state;
the OIDC sessions, ACL changes, gateway, native publication and binary checks are real.

Full automated Docker suite: 489/489; Docker lint and `build:m0`: passed. Code
review found two harness assumptions (reference expansion and SystemFolder's
special effective-type entry), which were corrected before the successful native
run; independent final review found no product-code defects. Run
`--transient-image-reads` separately; combining the two scenarios is rejected.
No merge, production publication, production recovery or journal reset was done.

## December 6 conflict-scoped acceptance

```powershell
docker compose -f compose.local.yaml up -d --build
node scripts/m0-pending-image-recovery-smoke.cjs --account-bound-recovery
node scripts/m0-pending-image-recovery-smoke.cjs --account-bound-recovery --held-conflicting-writer
```

Both runs passed all eight real local acceptance checks. Reports are retained at:

- `deployment/.local/pending-image-recovery/a82ab1a9-2183-4b3e-80f1-cb5650b75a3b/report.json`
- `deployment/.local/pending-image-recovery/2b93039f-7ea4-48b8-b933-51b19b7dbf26/report.json`

The first keeps the original pending intent after releasing its stopped writer;
the second deliberately retains both the stopped writer and legacy pending row.
Another timeline publishes three native variants while those original bindings
remain unchanged at seven checkpoints, including shared original image reads.
Both the original account in a renewed session and another real account with
owner Save are blocked before writing to the conflicting timeline. The foreign
account cannot discover or adopt the old draft; revoking the original account's
current Save also denies discovery/recovery. After original-key recovery and
exact stopped-request confirmation, that same timeline publishes successfully.

Stop evidence is the synthetic seed invocation's actual process exit, not an
elapsed timeout. The original intent is intentionally seeded through the local
Store/Coordinator; OIDC sessions, ACL checks, browser/API requests and native
publication are real. This does not establish a production invocation's stop.
Each run preserved original binary bytes and both parents' fields/settings/version,
sent zero browser HasPermission requests, removed only its own UUID fixtures and
returned the repository count from 3018 to 3018. Screenshots were inspected.

The final Docker suite passed **513/513**; Docker lint and `build:m0` passed.
Fresh visitor timeline library/detail and media library checks passed with zero
app errors, writes or HasPermission requests. Scoped CAS regressions also cover
same/different account holders, legacy scope derivation, immutable pending rows,
malformed held state and old-handler compatibility. No merge or production
publication/recovery was performed.

Rövid kézi ellenőrzés a helyi appban:

1. Nyisd meg a `https://localhost:8080` appot, majd egy timeline **Edit Timeline →
   List cover → Recover an unfinished publication** paneljét.
2. Kattints a **Check my unfinished publications** gombra. A tényleges backendfiók
   neve és azonosítója jelenjen meg; ellenőrzés ne induljon magától.
3. Saját régi draft új sessionből is megjelenhet, idegen vagy aktuális szerkesztési
   jog nélkül elérhetetlen draft helyett magyarázat jelenjen meg. Műveletet csak az
   eredeti kulccsal és az eredeti request igazolt leállása után zárj le.
4. A fenti helyi tesztben ellenőrizd, hogy a függő mentés mellett egy másik
   timeline publikálható, az eredeti timeline ütköző mentése viszont ugyanazzal
   és másik fiókkal is blokkolódik. Az idegen fiók nem veheti át a draftot.
5. Helyreállítás után ellenőrizz újra kézzel, majd készíts új előnézetet és
   publikálj a saját helyi teszttartalmon. Három képméret jelenjen meg; az eredeti
   kép és a szülő gyermektípus-beállításai maradjanak meg.
