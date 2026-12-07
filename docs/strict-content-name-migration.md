# Native CMS legacy name normalization

Keep the strict ECM no-whitespace naming rule. Normalize legacy internal Names
directly through the stock CMS API, preserving human titles, IDs, GUIDs,
references, original binaries and permissions. No application deployment,
dedicated rename endpoint, client UI or runtime alias lookup is required.
The PR77 global space exception is withdrawn. Old URLs need not remain usable;
private SEO redirect candidates are generated but never installed automatically.

## Native operator workflow

`scripts/inventory-content-names.mjs` acquires a bounded GET-only inventory.
`scripts/migrate-content-names.mjs plan` prepares an immutable version-2 native
manifest and old-to-new TSV, including paths changed by ancestor renames.
The normalizer matches the production .NET provider. Existing valid spelling
and casing stay unchanged; collisions and unsupported targets stop planning.

`prepare` uses only native GETs to save current identity, GUID/version stamps,
human/reference fields, original binary SHA256 and raw ACL for every affected
node. `apply` sends only `{Name}` PATCHes by numeric CMS ID, child-first.
Before each dispatch it saves the exact intent UUID/body/manifest binding and
rechecks the snapshot and shared lease. A terminal native ACK and matching
readback are required before continuing. A lost response stops later writes:
resume is read-only for that intent and never redispatches it. Keep the exact
audit and held lease until the original request is conclusively resolved.

The one-off operator reuses the existing site-wide `Coordinator` through the
official SDK. Its affected-node/subtree/name scopes exclude unrelated branches.
It checks persisted pending scopes without decoding private mutation bodies;
unsupported historical scopes fail closed for original-account recovery.
It never edits foreign writer/pending/receipt records. A legitimate own site
credential is required; browser credentials are not extracted. Native CMS
operators outside the application do not share its lease protocol. Fresh subtree
membership and pre/postconditions detect changes within the approved audit.

The CMS configuration contains `repository`, `project`, `authority`, optional
`caFile`. A separate private native credential JSON contains `backendAuth`
(`ApiKey` or `Bearer`) and `credential`. The private shared-guard configuration
uses the existing `repositoryUrl`, `authority`, `projectRoot`, `blobOptions`
(`siteID`, `token`, and the actual region), optionally `blobStoreName`.
Use ignored project directories; neither credentials nor private names enter Git.

```powershell
node scripts/migrate-content-names.mjs plan --inventory deployment/.local/name-inventory.json --config deployment/.local/name-cms.json --out deployment/.local/name-plan
node scripts/migrate-content-names.mjs prepare --manifest deployment/.local/name-plan/manifest.json --config deployment/.local/name-cms.json --credential-file deployment/.local/name-native-credential.json --audit-dir deployment/.local/name-audit
node scripts/migrate-content-names.mjs apply --manifest deployment/.local/name-plan/manifest.json --config deployment/.local/name-cms.json --credential-file deployment/.local/name-native-credential.json --audit-dir deployment/.local/name-audit --guard-config deployment/.local/name-shared-guard.json --approve-sha256 <reviewed-sha256>
node scripts/migrate-content-names.mjs verify --manifest deployment/.local/name-plan/manifest.json --inventory deployment/.local/name-inventory-after.json
```

The final verifier checks affected identities, fields and paths; legitimate
unrelated edits/creates/deletes are reported separately. New affected descendants
fail verification. Native versions/modification dates change on a Name save.
Renaming back to an illegal Name is not a supported rollback. Preserve backups,
original images and the immutable audit; do not promise an automatic reversal.

## Evidence and actual state, 2026-12-07

Fresh production inventory: 3006 nodes, 2874 direct normalizations, 2948 affected
paths, no collisions. All affected GUID/ACL/binary snapshots were prepared
GET-only under `deployment/.local/direct-cms-rename-2026-12-07/plans/1a99f826-9248-4a20-9548-3b25ac5772b6/`.
The old-to-new TSV is a **planned migration**, not a record of applied production
changes. No production Name has been changed. Execution remains blocked on a
legitimate site credential and original native stopped-proof/recovery for an
overlapping account-1 operation. Account 1 is distinct from account 1154.

Fresh strict SnAuth Docker acceptance uses runtime `ff960d88-3f6e-4a64-88dc-9284eb325d37`
and fixture `ab02694c-fd99-4611-8df1-1ba310e5c186`. Three actual native CMS PATCHes
rename restored Alien1234, Folder1171 and MediaItem1672. All 48 paths, 3027 human
field/reference records, GUIDs and seven original image hashes match. No app
rename API is called. The fixed M0 Timeline save hook canonicalizes six existing
read-policy dependency denies; the acceptance driver retains raw ACL proof and
checks no new/lost allows or removed denies. This exception is local only:
the production engine rejects any raw ACL change beyond approved path metadata.

Two distinct Chromium processes complete natural SnAuth login, seven-source
preview, three variant uploads, seal and plan/apply. Both the ordinary editor's
own timeline and the non-builtin Administrator's migrated Alien publish, and
all six published variant hashes match their previews. A further fresh login
renders the seven-poster cover on the new Alien URL with its original title.
HasPermission HTTP requests: 0. The first attempt failed before publication on
a missing test query-root read ACE; that local-only fixture prerequisite was
recorded and corrected before the successful second attempt.

Private evidence: `deployment/.local/strict-name-acceptance-2026-12-07/runs/ab02694c-fd99-4611-8df1-1ba310e5c186/`.
Own fixtures are cleaned (3037→3023); five Alien proof nodes remain only in the
preserved clone. The original Docker environment is restored and restartable.
Snapshot latency remains separate open work. No content polling, cover redesign,
permission-probe endpoint, merge or production deployment is part of this change.

## Magyar kézi ellenőrzés

1. Az auditált CMS-átnevezéshez ellenőrizd a privát terv hashét és a régi → új
   listát; nincs hozzá kliensdeploy-előfeltétel. Bizonytalan ütköző mentést csak
   az eredeti account/terv/kulcs szabályos helyreállításával rendezz.
2. A tényleges átnevezés után az új Alien URL-en ellenőrizd az eredeti címet,
   bejegyzéseket és képeket, majd készíts friss borítóelőnézetet és publikáld.
3. Nyisd újra az oldalt: a publikált borító maradjon meg, a forrásképek hash-e
   egyezzen az audittal. Joe dönt a PR merge-ről és bármely deployról.
