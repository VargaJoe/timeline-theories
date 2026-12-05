# Recovering an old cover publication

An unfinished image draft from an earlier session can hold the application's
shared pending-write fence. A new publication on another timeline then receives
`pending_recovery_required`. Retrying that rejected new job cannot finish the
older operation. Its immutable failure must not be presented as an uncertain
write belonging to the new image set.

The production report on 2026-11-16 was traced, read-only, to the unfinished
2026-11-07 Eastrail draft. Deploying new code preserves that journal; deployment
alone does not resolve the pending native outcome.

## User flow

1. Sign in as the backend user who started the old publication and open a
   timeline's **Edit Timeline → List cover** panel.
2. Expand **Recover an unfinished publication** and click
   **Check my unfinished publications**. Nothing is fetched or polled until this
   explicit action. The old draft may belong to a different timeline.
3. Select the original publication and click **Check original saved outcome**.
   If the native result is complete, its original receipt is reconciled.
4. If still unconfirmed, an operator must verify that the exact original server
   request has stopped. Its immutable registration supplies a reference, not
   stop evidence. A timeout, an old timestamp, or another released writer does
   not establish this. Only then confirm the checkbox and click
   **Close original failed attempt**.
5. Prepare a fresh preview and publish. Closure keeps the original artwork,
   published artwork and partial generated copies; it does not roll them back.

Recovery uses the existing `/images/recovery` endpoint, original operation and
original idempotency key. It sends **zero SenseNet writes**. A successful saved
receipt wins over abandonment. Explicit abandonment archives an unconfirmed
failed attempt, releases its pending fence, and preserves its native partial
state. No upload or native creation is redispatched by recovery.

## New discovery endpoint

`GET /api/v1/images/recovery/pending` requires the current backend owner session
and `covers:write`; delegated credentials cannot call discovery. It returns only
that backend identity's own recoverable **image drafts**, after renewing current
owner Save access. Renewed browser sessions can recover their earlier sessions'
drafts. Foreign operations, payloads, before-states and principals are not
disclosed.

The endpoint verifies the saved payload/hash, manifest binding and deterministic
`generationId:draft` key against the original operation ID. It searches at most
200 immutable writer registrations, using bounded strong reads. An incomplete
scan or missing registration returns no guessed references; the exact request
reference must then be supplied by the operator. Registration is never accepted
as proof that an invocation stopped.

Discovery is `no-store` and writes no aliases, receipts, transfers, coordinator
records or repository content. Other pending actions and custom agent keys still
need their original saved plan/key; this is not a general journal reset tool.

## Account and access when discovery is empty

The shared pending fence can belong to a different backend account. Current
edit access does not make that account's draft yours. The December 5 read-only
investigation correlated the older pending draft and its immutable request
registration with one account, while the newly rejected job belonged to another.
Exact private references are retained in the ignored local evidence and project
memory, rather than published in this document. The previously abandoned attempt
was a third, already terminal operation.

Discovery now returns the **current authenticated backend account** plus
`pendingState`: `clear` only when the shared pending index was empty at the check,
`recoverable` when authorized own drafts are available, or `unavailable` when a
shared pending write cannot be offered to this account. The last state covers
another account, revoked access, unsupported operations and unverifiable original
keys without disclosing foreign identities, owners or operation references.
The browser retains this envelope instead of discarding it when unwrapping
`data`. Resolving one attempt asks for an explicit recheck; it does not claim that
all shared blockers are gone. No automatic discovery or content polling is added.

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
or edit live journal files. It checks another timeline's rejection/unlocked
selection, explicit discovery from a renewed real OIDC session, original-key
reconciliation/closure, then a real fresh publication of three native variants.
The original binary hash and initial/final repository counts are checked.
Uncertain own state is preserved on failure. This proves the local recovery/UI
flow, not an interrupted cloud commit or production stop evidence.

The final successful run is recorded in the ignored project-local report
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

Rövid kézi ellenőrzés a helyi appban:

1. Nyisd meg a `https://localhost:8080` appot, majd egy timeline **Edit Timeline →
   List cover → Recover an unfinished publication** paneljét.
2. Kattints a **Check my unfinished publications** gombra. A tényleges backendfiók
   neve és azonosítója jelenjen meg; ellenőrzés ne induljon magától.
3. Saját régi draft új sessionből is megjelenhet, idegen vagy aktuális szerkesztési
   jog nélkül elérhetetlen draft helyett magyarázat jelenjen meg. Műveletet csak az
   eredeti kulccsal és az eredeti request igazolt leállása után zárj le.
4. Helyreállítás után ellenőrizz újra kézzel, majd készíts új előnézetet és
   publikálj a saját helyi teszttartalmon. Három képméret jelenjen meg; az eredeti
   kép és a szülő gyermektípus-beállításai maradjanak meg.
