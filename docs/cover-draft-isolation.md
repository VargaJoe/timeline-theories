# Cover draft isolation and snapshot reads

An unfinished draft creates an unpublished UUID generation. It does not own the
timeline's active cover. Another authorized editor can create, upload, seal and
activate a different generation on the same timeline while the original intent,
request registration and held invocation remain intact. Discovery describes only
the current account's work; foreign-only pending state is `clear`.

The original backend account still recovers its own uncertain publication with
the original key and operation, including after session renewal or through its
own delegated credential. A new generation/key cannot bypass that account's own
pending work on the same owner. No account can adopt another account's draft.

## Resource and compatibility boundaries

The historical `mutationScope` derivation remains frozen to validate v1 saved
rows. Validated payloads/before-states then yield an effective v2 footprint.
Comparison never rewrites an old holder's raw scope, nonce, principal, payload,
hash or original registration. Each active invocation still releases only itself.

Draft creation, variant writes and sealing reserve their generation and its
numeric alias. Canonical root setup commutes because it only creates a fixed-name
root, never patches an existing active selection. Activation reserves a separate
exclusive selection resource and checks current source stamps and ACL. Two active
selection changes, mutation of the same generation, and destructive hierarchy
changes retain their actual conflict checks. An uncertain activation is an actual
selection write, and is not treated as an additive draft.

Only definite `ContentNameAlreadyExistsException` or `NodeAlreadyExistsException`
POST rejection permits fresh, caller-authorized reuse of an exactly bound
canonical `(images)` SystemFolder. Arbitrary 409s, denial and timeouts do not.
Timeouts remain uncertain and are never internally replayed. A delayed old create
cannot reset an existing canonical selection.

Existing legacy `_images` storage needs a further compatibility boundary: a late
canonical create could shadow it. Its activation and staging retain root binding
protection until an explicit preserving migration; no automatic migration or
pointer rewrite is performed. Malformed/unverifiable saved state stays closed.

## Snapshot performance

Each exact snapshot now uses one caller-authorized full GET with the stock
`AllowedChildTypes,MediaItem` expansion, followed by allowlisted projection and
type/path/ID checks. Original binary HEAD and image selection reads overlap,
with every started branch drained before errors return. Canonical denial still
cannot fall back to legacy storage. No privileged schema or HasPermission query
is used.

Client code shares only unfinished reads within the same identity and invalidation
epoch. Settled batch reads remain fresh; changing identity or invalidating reads
prevents old responses populating the cache. Apply invalidates before dispatch
and after every result, including partial receipts and lost responses, preserving
the exact saved plan/key. Snapshot batches use at most eight complete caller-ACL
reads concurrently, including image discovery; list routes and preview-source
reads keep four workers. List routes retain their
prior 403/404 omission behavior. No polling/refocus refresh is introduced.

Production read-only baseline on December 6, deployed commit `bc23298b`:
31 entry snapshots **3511 ms**, 31 media snapshots **8341 ms**, native entries
route **10141 ms**. These are anonymous API observations, not the signed-in
browser's entire page time. Controlled tests reduce original-image reads from
five sequential waves to three, and 31 list reads from 31 waves to eight.
The first preview measured 2487 ms for entries, 3854 ms for the entries route,
and 9115 ms for media. Media latency therefore still needed work; snapshot
concurrency was raised from four to eight complete reads with explicit bounds,
input-order and failure-drain regressions. M0 reader/Visitor comparisons across four types preserve all eight snapshots and
revisions, including unchanged denial of the existing private fixture.

## Reproduce in the local project

```powershell
docker compose -f compose.local.yaml up -d --build
node scripts/m0-pending-image-recovery-smoke.cjs --account-bound-recovery --foreign-draft-isolation --held-conflicting-writer
```

The test seeds a synthetic legacy stopped intent through the real local
Store/Coordinator. Actual synchronous seed-process exit supplies its stop
evidence. Accounts, renewed OIDC, ACL checks, native storage and publication are
real. This does not prove a production invocation stopped. The harness verifies
foreign same-owner publication, unchanged original bindings, delayed native
root-create rejection without pointer changes, own recovery, original binary
hashes, parent settings/version and UUID-only cleanup against the baseline count.

Magyar kézi ellenőrzés, kizárólag helyi teszttartalmon:

1. Az egyik fiók régi, függő draftja mellett másik jogosult fiókkal ugyanazon
   timeline-on készíts és publikálj új borítót. Három méret és az új generáció
   jelenjen meg; az eredeti függő rekord maradjon változatlan.
2. A másik fiók recovery-listája ne mutassa az idegen draftot és ne kérje annak
   helyreállítását. Saját régi draft új sessionből is csak aktuális Save joggal
   és az eredeti kulccsal állítható helyre.
3. Az eredeti képek és szülőbeállítások maradjanak meg. A teszt után csak a
   futás saját UUID-fixturejei tűnjenek el.
4. Friss látogatói oldalon ellenőrizd a timeline- és médialistát, részletoldalt,
   képeket és a snapshots kérések számát. HasPermission kérés ne legyen.

Production merge, publication and original-operation recovery remain separate
owner actions.

## Local acceptance, December 6

Full Docker suite: **575/575** after the eight-read batch follow-up; Docker lint
and `build:m0` passed. The ten-case
native run passed at
`deployment/.local/pending-image-recovery/e36404e9-de9b-4a7f-98d8-e4dd07cd224d/report.json`.
It retained the old pending row, immutable registration and raw held scope/nonce
while a different real account published on the same timeline. The delayed native
root POST returned `NodeAlreadyExistsException`; the selected generation and
native subtree remained unchanged. Renewed original-session ACL denial, original
exact-key zero-write closure and later own publication passed. Original bytes and
parent settings/version were preserved, zero browser HasPermission calls, and
UUID-only cleanup returned **3018 → 3018** repository records.

Independent review found and corrected stale flights after partial/uncertain
applies and the legacy-root shadowing case. Both have dedicated regressions and
no open review findings remain. The stopped intent is synthetic local state;
this evidence does not establish a production invocation stopped or prove an
authorized production publication completed.

The final eight-read batch was also checked through the actual M0 gateway:
eight ordered snapshots across the four types, duplicate snapshot equality,
private-content 403 and no partial data or repository writes.
