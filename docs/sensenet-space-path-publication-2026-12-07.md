# SenseNet publication failure on existing space-containing paths

The production image-root POST fails because the ECM's content-naming rule
rejects ASCII spaces in an existing timeline's path. The accepted correction is to normalize legacy internal names while keeping the
strict naming policy. The earlier global space exception is withdrawn. See the
[name migration handoff](strict-content-name-migration.md).

## Direct production evidence

Saved job `d5510419-430b-4d83-b70a-da3fbe2ba523` for caller 1154 and owner 4844
completed at `2026-12-07T12:38:00.321Z` with repository POST500/unclassified.
The matching ECM log at 12:38:00Z contains `InvalidPathException` while saving
the `(images)` SystemFolder beneath:

```text
/Root/Content/timelines/Timelines/Alien - Predator - Blade Runner Shared Universe
```

`RelationalDataProviderBase.IsTreeLockedAsync` calls
`RepositoryPath.CheckValidPath(path)` before its SQL query. The latter derives
the path expression from `ContentNaming.InvalidNameCharsPattern`. Production
sets `sensenet__contentNaming__InvalidNameCharsPattern` to an expression containing
`\s`, which includes ordinary U+0020 spaces. The failing path contains ordinary
ASCII spaces; its complete `(images)` path is 90 characters with no non-ASCII
characters. This is path validation during save, before a tree-lock SQL query.

The inspected production image is
`sensenetcsp/sn-api-sql:fix-schema-definition-names@sha256:f90f3e45d38e4cfc337b410d2a76f8ec8acd574619e54aa1e16b9ad555e5dd35`,
source revision `e38ad20d5421365b895060eddad84d1dca165fa5`. The pinned
[native check](https://github.com/SenseNet/sensenet/blob/e38ad20d5421365b895060eddad84d1dca165fa5/src/Storage/Data/RelationalDataProviderBase.cs#L1655)
and [path-pattern derivation](https://github.com/SenseNet/sensenet/blob/e38ad20d5421365b895060eddad84d1dca165fa5/src/Storage/RepositoryPath.cs#L41)
match the exception stack.

## Authentication coverage

Earlier local tests used IdentityServer. Production discovery confirms SnAuth.
An isolated Docker clone now uses the official SnAuth server, actual native
login/callback and end-user Bearer tokens. A new ordinary editor and a separate
non-builtin Administrator both complete seven-source preview, three variant
uploads, seal, plan/apply and active-image byte readback. Separate sessions and
refresh rotation also pass. No HasPermission requests occur.

With the original local naming rule, a draft on the restored Alien timeline
(production 4844 mapped to local 1234) also succeeds. Its own empty generated root
was removed afterward, while the parent fields/version and original image
hashes remained unchanged. This explains why SnAuth-only parity did not
reproduce the production failure.

## Owner decision: normalize legacy names

Joe rejected relaxing the global naming rule. The Compose override previously
shipped in PR77 is removed and must not be applied. Existing internal `Name`
values will be normalized with the unchanged strict native rule; `DisplayName`
and `Title`, content IDs, references and original images are preserved.

The latest owner instruction explicitly permits old URLs to stop working.
A private old-to-new path audit and optional SEO redirect candidate list replace
the earlier compatibility rollout. No aliases or automatic redirect lookup is
added. See [the executable migration workflow](strict-content-name-migration.md).

An uncertain saved publication still needs its original account, exact key and
explicit stopped-request confirmation. Renaming does not authorize resetting
its journal, replaying its native request, or bypassing a conflicting write.
The editor's honest recovery wording from PR77 remains independently useful.

## Historical diagnosis tests — global exception is not the accepted fix

- The exact production naming expression reproduces app HTTP 502/native POST500 on
  restored Alien owner 1234. Bounded native logs correlate the exact request time,
  path, `InvalidPathException` and all three relevant stack frames. The ordinary
  user's hyphen-only control root POST succeeds with native HTTP 200.
- The same clone then changes only the naming expression. App, SnAuth, SQL,
  native data volume and app journal remain bound to the same instances/data;
  pending/writer/job records remain byte-identical across that transition.
- Recovery from fresh real SnAuth sessions returns metadata-only HTTP 409. An exact-key
  retry retains the same operation/payload but creates a new terminal metadata
  invocation, so its latest request also needs explicit stopped confirmation.
  The supported abandon returns HTTP 200, pending=false and repositoryWrites=0 before
  any new generation is prepared. No journal or writer record is edited manually.
- A later normal draft on the same restored Alien owner succeeds with app HTTP 201.
  Its native parent fields/version and all original source hashes are unchanged.
  Only its newly created inactive root and empty generation are then removed.
- A fresh ordinary editor and a non-builtin Administrator each complete natural
  SnAuth login in separate Chromium processes, seven-source canvas generation,
  three uploads, seal/plan/apply, active-generation re-read and three exact binary
  SHA256 matches on their own ASCII-space-containing timeline names.
  HasPermission HTTP requests: 0. Browser certificate validation stays enabled.
- Docker verification: 678 existing tests plus 3 new naming-policy tests, build
  and lint pass. The independent .NET 8/Node 22 review compares 65,536 BMP characters
  and a 56-character matrix: only U+0020 changes. Actual native RepositoryPath
  methods accept the legacy owner/root paths and retain other validation rules.
  The isolated runtime's 30 guard tests and read-only preflight pass.

Earlier setup reports are retained: the native control returns 200 rather
than the harness's initially expected 201; an ordinary-user frontend preflight
needs read access on the local query root. The latter is provided by an own-user,
non-inherited local-only read ACE, with original-content access unchanged, and
removed during cleanup. Neither setup correction is a production ACL change.

The final naming-pair clone cleanup returns 3041→3018 and removes its own users,
grants, sessions, membership and ACEs. The original repository/IdentityServer/app
are restored with the original images/configuration, database row counts,
environment files, native-volume baseline and app-journal hash verified.
A fresh read against that restored original runtime confirms all seven original
image SHA256 values, 3018 contents and original Administrators membership
`[1,1136]`. `npm run local:check` passes. All clone databases, volumes and evidence
are retained separately, with the test containers stopped.
No production mutation, merge or deployment was performed.

The local GUID-capable core is built from pinned SenseNet revision
`c56c0d6a8c62bcf3d39421387c74d92316b4bcdf`, with the existing M0 security
handler. The relevant path-check implementation was also checked against the
production source revision above. The local pair isolates a configuration
change on the same core; it does not claim byte-identical production binaries.

Private evidence is preserved under
`deployment/.local/path-naming-repro-2026-12-07/runs/c499b0b2-7659-4e7d-83f1-fb2c4d20cfbd/`.
The accepted browser report is `full-publication-naming-fixed-access-report.json`;
the native failure proof is `native-invalid-path-proof-1f6bfdf7-8dc7-4708-80d6-431c18e055ab.json`.
Credentials, raw job inputs and generated image bytes are excluded from this PR.

## Snapshot latency remains open

A snapshot reads authorized fields, image descriptors and a revision hash for
stale-write detection. Its image checks can add native binary HEAD and image-root
discovery requests. It does not poll for content changes.

For the same eight IDs and scoped credential, the local production-pattern
samples were 774/683/685ms after a 1225ms warmup. After the ECM process replacement,
the first sample was 11498ms and the next three were 748/905/1880ms. This does not
demonstrate a speedup. One subsequent instrumented native batch took 4411ms:
one identity read, one batch search, seven binary HEADs and sixteen image-root
GETs. The search took13ms; slow HEAD/root requests reached about4378ms. Native
timings include embedded SnAuth validation. The historical cold delay's exact
cause and production latency remain unproved; this change claims no snapshot fix.

## Current handoff

Use the [strict name migration handoff](strict-content-name-migration.md).
The historical global-setting experiment above proves the rejection mechanism;
it does not approve changing production naming or prove the data migration.
Joe retains merge and deployment. No production data was changed in this work.

See also the earlier [root-race and snapshot handoff](publication-502-and-snapshot-handoff-2026-12-07.md).
