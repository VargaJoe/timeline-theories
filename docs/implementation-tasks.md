# Timeline Theories — implementation status and next work

## Personal lists and assistant workflow

The [December 29 roadmap](fejlesztesi-terv-2026-12-29.md) prioritizes user-created lists and autonomous content management together. The [assistant workflow](assistant-workflow.md) covers M2A through M6. M2A provides an independent assistant creating a list and a fresh session editing it from its link. M2B covers manual editing, search, mobile reading and shareable order views. Local acceptance uses stock SenseNet and SNAuth.

The [October 14 feature audit](feature-status-audit-2026-10-14.md) records the historical baseline for Stories 01–32. Use the roadmap for priorities and current tests for acceptance.

## Publication and performance

The ECM rejected image storage under legacy paths containing spaces. Keep its
strict naming policy. The PR77 global exception is withdrawn. New internal
names must be free of whitespace. Human titles can still contain spaces.
See the [CMS audit and verification](strict-content-name-migration.md) and
[original diagnosis](sensenet-space-path-publication-2026-12-07.md).
The [P0–P5 optimization work](optimalizalasi-terv-2026-12-15.md) concluded with [PR #85](https://github.com/VargaJoe/timeline-theories/pull/85). Keep visitor reads independent of editor snapshots and check that a simple title save still needs a single SN Client update.

## Delivered foundations

- Timeline, media and entry creation/editing/deletion; media reuse through distinct occurrences; complete position reordering; chronology notes and arc fields.
- Public timeline browsing and concrete repository permissions, including shared-media and binary-cover targets. M0 local snapshot/restore and environment preservation.
- Existing Trakt list import. Preserve imported content and exercise core workflows without Trakt in M2A.
- Metadata preview/apply, book search/import and book editing are implemented. See the M1 verification record for provider coverage.
- ZIP/TSV import/export with existing-local-media references, ABC browsing and incremental loading, covers, OIDC and alternative SNAuth mode.
- M0 [PR #47](https://github.com/VargaJoe/timeline-theories/pull/47) and [dependency maintenance](dependency-maintenance-2026-10-13.md) are merged.

## M1 implementation and validation

The assistant uses the application HTTP API. The optimized browser paths use SN Client directly for routine reads and edits. [M1 connection and hosting](m1-native-api.md) records client authentication, inventory coverage and retry limits. [M1 verification](m1-verification.md) records the operations and tests at that milestone. The original commission below describes the M1 scope.

### Accepted M1 commission

An external assistant must reach the site's existing domain operations through an authenticated HTTP API: search/read, media and book metadata/covers, timeline management, distinct entry occurrences and explicit ordering, metadata proposals, and existing import/export. Include real writes and an external-client → local SenseNet → UI demonstration in this milestone.

The UI and API share validation and permission rules. Supply capability/OpenAPI discovery, scoped access, read-only preview, explicit apply, retries without duplicate writes, version conflicts and useful operation results. Preserve data, editorial order and environment selection.

The complete implementation commission is [M1 agent API session prompt](m1-agent-api-session-prompt-2026-10-14.md). [API documentation](api-documentation.md) describes the shared native gateway and browser services. The [2026-10-13 Trakt-first prompt](m1-session-prompt-2026-10-13.md) is superseded.

## Integrated features and follow-up

- M3 covers cloning, bulk changes, tags, cross-references and catalog maintenance.
- M4 covers mixed timelines and story arcs.
- M5 covers data quality and portable round-trip export/import.
- M6 covers personal progress and ratings.
- Automatic metadata lookup uses OMDb and TMDB. Evaluate additional public data sources for coverage, attribution, availability without credentials and request limits. Explicit Trakt import remains optional and last in priority.
- Profile the assistant gateway separately from the optimized browser paths. The multi-step verification spends most of its upstream requests on reads. Keep performance measurements scoped to the operation under test.
- Framework and SDK major migrations remain separate.

Supabase/Clerk proposals, admin-email heuristics and browser/static API-key authentication are not current requirements. SenseNet ACLs remain authoritative. Ordinary .env/hosting configuration chooses the target; only explicit M0 commands choose the isolated local profile. Implementation-agent tests/writes remain local; Joe retains merge/deploy control.
