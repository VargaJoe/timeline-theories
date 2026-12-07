# Strict legacy content name migration

Keep the production no-whitespace naming policy. Rename only existing invalid
internal `Name` values with the same native normalizer. Preserve human titles,
IDs, references, ACLs and original images. The global naming exception from
PR77 is withdrawn and removed. Old URLs need not keep working; no runtime alias
or redirect lookup is added.

## Auditable workflow

`scripts/migrate-content-names.mjs` uses the existing scoped application API,
plans, exact apply keys and mutation journal. It does not write directly to
SenseNet. `rename` is a bounded Name-only command, including Folder targets
strictly below MediaLibrary. Collection roots and system storage are excluded.
Caller Open/Save permissions and type-specific grant scopes remain required.
Complete configured inventory is used for conflict fencing, never to grant
the caller access or expose hidden descendants.

The saved migration manifest contains the input hash, exact target identities,
old/new names, direct and implicit descendant paths, and child-first ordering.
Already valid names keep their spelling and casing. Empty names, unsupported
targets, incomplete trees, excessive paths and case-insensitive sibling
collisions stop planning. No automatic suffix or silent collision resolution.

Each target has saved before/after snapshots, preview, exact apply plan/key,
operation receipt and timestamps. Every write is journaled before dispatch.
A lost response stops later renames; resume uses the original plan/key or reads
its saved job. There is no timer-based abandonment or new-key bypass. An
unresolved overlapping publication must be recovered through its own supported
account/key flow before the rename can run. Other branches remain editable.

Use ignored project directories: these files contain private content names.
The public client configuration follows `scripts/m1-client.mjs`; a scoped
credential goes in a separate private file, never an argument or checked-in file.

```powershell
node scripts/inventory-content-names.mjs --config deployment/.local/name-client.json --native-token-file deployment/.local/native-read-credential.json --backend-auth ApiKey --out deployment/.local/name-inventory.json
node scripts/migrate-content-names.mjs plan --inventory deployment/.local/name-inventory.json --config deployment/.local/name-client.json --out deployment/.local/name-plan
node scripts/migrate-content-names.mjs apply --manifest deployment/.local/name-plan/manifest.json --config deployment/.local/name-client.json --token-file deployment/.local/name-grant.json --audit-dir deployment/.local/name-audit --approve-sha256 <reviewed-manifest-sha256>
# Only after inspecting a stopped/lost outcome; retains every original plan/key:
node scripts/migrate-content-names.mjs apply --manifest deployment/.local/name-plan/manifest.json --config deployment/.local/name-client.json --token-file deployment/.local/name-grant.json --audit-dir deployment/.local/name-audit --approve-sha256 <same-sha256> --resume true
node scripts/inventory-content-names.mjs --config deployment/.local/name-client.json --native-token-file deployment/.local/native-read-credential.json --backend-auth ApiKey --out deployment/.local/name-inventory-after.json
node scripts/migrate-content-names.mjs verify --manifest deployment/.local/name-plan/manifest.json --inventory deployment/.local/name-inventory-after.json
```

Input inventory format: `{scope,total,rows}`; rows include
`Id,ParentId,Name,Path,Type,ModificationDate` and, where available, `NodeGuidText`.
It must cover the entire project tree with stable counts and unique IDs. GET-only
inventory acquisition is separate from application write authorization.
The gateway must have the new rename API deployed before applying a plan.
The native read credential file uses `{ "token": "..." }` or plain text and
never enters the audit. Inventory is GET-only; `--backend-auth Bearer` is also
supported. It records current actor ID and rejects changing/incomplete pages.
Collected human fields and numeric references are compared after migration.
Rename-only snapshots additionally prove the original CoverImageBin bytes with
a bounded SHA256 read; ordinary page snapshots gain no extra binary download.

`old-to-new.tsv` includes descendant paths changed implicitly by a folder rename.
`seo-candidates.private.json` contains Timeline route candidates only and is
**not installed**. Check public visibility before publishing any redirect list.
Keep numeric IDs and the private audit even if SEO redirects are never deployed.

Native versions and modification dates change on a Name save. A PATCH back to
an illegal old name is not a supported rollback under the strict rule. Preserve
the database backup, original images and audit for recovery; do not promise an
automatic reverse rename.

## Evidence and rollout state

Read-only production inventory: 3006 records, 2874 invalid legacy names,
including 54 Timelines, 1387 MediaItems, 1385 TimelineEntries, 8 BookMediaItems
and 40 nested media Folders. All 3006 native normalization results match the
JavaScript helper; the 132 valid names remain unchanged. No sibling collision,
empty candidate or excessive projected path was found. Maximum candidate length
is 78; maximum projected path length is 133. The independent provider comparison
uses the actual production image's .NET 8.0.34 assemblies, not just a JS regex.

Production has only been read. No production rename, merge or deployment has
been performed by the agent. Production application deployment is a separate
Joe-owned step before running the audited migration.

Automated Docker validation: 718 tests pass, M0 build and lint pass. The
normalizer also matches all 3006 production names against the actual native
provider. Review regressions cover a replaced cached plan, repeated resume
after a contradictory failure, NodeGUID mismatch, binary replacement/removal,
reconciliation while an unrelated writer remains held, and the actual HTTPS
HTTP 200/empty/no-Content-Type response returned for an absent native cover. No unresolved
blocking finding remains from these reviews.

## Actual strict SnAuth Docker acceptance

The six production naming leaves remain unchanged throughout the test. The
actual restored Alien Timeline 1234, media Folder 1171 and MediaItem 1672 are
renamed child-first through the application plans API and CLI. The 48 affected
paths match the manifest, including valid child 1688 whose Name stays unchanged.
All 3027 pre-publication project records retain human fields, numeric references,
IDs, parent links and native GUIDs. All seven original binary hashes match.
Whitespace-containing create/rename Names return 400 before dispatch; a read-only
grant and the ordinary account's attempted Alien rename are denied with 403.

The local M0 Timeline save hook canonicalizes ACL dependency denies. The raw
Alien ACL is therefore not byte-identical: its fixed read-only subject gains
six explicit denies, and some Visitor deny provenance becomes local. Source
replay and raw before/after ACLs prove zero new allows, lost allows or removed
denies; inheritance, propagation, identities and public state stay the same.
Folder/media ACLs match after the approved path metadata rewrite. No ACL API
mutation is performed by the rename implementation. This precise M0 exception
does not apply to production; retain fresh production before/after ACL evidence.

Two distinct Chromium processes complete natural SnAuth login, seven-source
canvas generation, three uploads, seal and plan/apply. The ordinary editor
publishes its own hyphen-named timeline; a separate non-builtin Administrator
publishes the migrated Alien 1234. Both fresh active-presentation reads match
all three generated variants byte-for-byte. HasPermission HTTP requests: 0;
certificate validation remains enabled. No native browser write/upload bypass.
An additional fresh natural login opens the renamed Alien route, retains its
displayed title, enters edit mode without saving and renders the published
seven-poster cover after scrolling it into view. The screenshot was inspected.

Private evidence is under
`deployment/.local/strict-name-acceptance-2026-12-07/runs/4848467e-8c93-4edc-8fb8-908057c93ef4/`.
The migration has exact per-target plans/keys/receipts and raw ACL snapshots;
`full-publication-strict-normalized-v1-report.json` records both successful users.
No private production inventory, native credential or image bytes enter Git.

Own fixture cleanup verifies 3037→3023: only the five generated Alien cover
nodes remain beside the 3018 cloned baseline records. Temporary users, grants,
sessions, ACEs and membership are removed; raw evidence stays private. The
migrated clone is then stopped and retained. The original Docker environment
is restored with its original images, sorted environment, mounts, profiles,
protected files, Blobs hash and database counts. A separate fresh read verifies
all 3250 original Id/Name/Path rows, all seven original binary hashes and 3018
project contents; App/API, native repository and original Identity are HTTP 200.
The final frozen controller reaches `restored`; independent read-only
reconciliation also passes. An earlier broad Config-order false positive remains
in its historical failed-run evidence; it did not alter original data.

## Magyar kézi ellenőrzés

1. A review-zott alkalmazásverzió merge/deployja után ellenőrizd a privát
   átnevezési terv hashét és ütközéslistáját; a szigorú ECM névszabály maradjon.
2. A mentett accountnak megfelelően rendezd az esetleges bizonytalan, ütköző
   publikálást. Más account draftját ne vedd át és ne töröld kézzel a journalt.
3. Az auditált átnevezés után az új Alien URL-en ellenőrizd a címet és
   bejegyzéseket, készíts friss borítóelőnézetet és publikáld. Újranyitáskor is
   az új borító jelenjen meg; az eredeti képek maradjanak meg.

Snapshot latency is a separate open issue. This migration adds no content
polling, refocus refresh, per-page alias lookup or HasPermission HTTP request.
