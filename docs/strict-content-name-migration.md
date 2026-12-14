# SenseNet name correction and cover checks

The [December 7 diagnosis](sensenet-space-path-publication-2026-12-07.md)
traces the failed image-folder creation to spaces in an existing parent path.
Keep the strict ECM rule. The app checks whitespace on new or explicitly
updated internal names. Readable titles and legacy reads still allow spaces.

## Production CMS audit, December 13

All 2,874 internal name changes received HTTP 200. The final inventory
contained 3,006 nodes and no remaining names requiring normalization.
Readback matched the planned 2,948 paths, including 74 changes inherited
from an ancestor. IDs, GUIDs, displayed fields, references, ACLs and 414
original image hashes matched the baseline. The application still served
the legacy cover for timeline 4844 at the final check.

The operator used the native SenseNet account to update internal names by
numeric ID. The CMS changed paths and revision metadata as part of saving.
There was no application release, Netlify login, journal edit or automatic
redirect installation. No bulk write command ships with the app.

On two records the CMS also changed the displayed label to match the new
internal name. Readback stopped the batch. One label-only correction returned
HTTP 500 while its parent path still contained spaces. After normalizing the
parents, the operator restored both original labels and verified the results.
The remaining 200 name updates explicitly included each original display
name. Preserve these labels when correcting similar paths.

The first change was timeline 4844. Its new web address is
[Alien – Predator – Blade Runner Shared Universe](https://timelines.vargajoe.hu/timelines/alien-predator-blade-runner-shared-universe).
Its 32 paths passed readback. The public content API returned the same title,
and seven preview sources matched the original image hashes. This read-only
check did not publish a live cover. An unfinished publication still needs its
original recovery procedure. Never infer that a write stopped from its age.

Private evidence stays under `deployment/.local/cms-2026-12-13/` in the
project workspace. The plan directory is
`plans/72189801-58f1-4e5a-82a4-1322fd4b89a4/`. Use the **applied** mapping
in `verified-067eb63a-8d76-4801-a186-6d35b6243615/old-to-new.tsv` and the
adjacent `verification.json`. The top-level TSV is the original proposal.
The per-ID records in `alien/steps/` and
`remaining/audit/steps/` contain the initial requests. The continuation and
the two label corrections are in `tail/names/` and `tail/labels/`. Keep the
interrupted audit together with these records. The private redirect candidates
require visibility review. The ECM may reject a legacy invalid name on rollback.

## Publication proof on the isolated Docker repository

On December 7, two fresh Chromium sessions signed in through SnAuth as
different users. The ordinary editor published on an owned timeline and the
administrator published on the renamed Alien clone. All six served variants
matched their previews. A third login showed the published seven-poster
cover and original title on the new URL. Zero HasPermission requests were
observed. The local custom security handler canonicalized six dependency
denies. Production verification checks the raw ACL with only path metadata
adjusted. No production permission was granted for this test.

The preserved test reports and screenshot are under
`deployment/.local/strict-name-acceptance-2026-12-07/runs/ab02694c-fd99-4611-8df1-1ba310e5c186/`.
The original Docker repository and application journal were restored.

## Kézi ellenőrzés

1. Nyisd meg az új Alien-oldalt. Ellenőrizd a címet és a 31 bejegyzést.
2. Szerkesztőként nézd meg a borító előnézetét. Ha korábbi mentést jelez
   az oldal, az eredeti műveletet ellenőrizd, ne indíts új mentést.
3. Sikeres publikálás után nyisd újra az oldalt egy másik munkamenetben.
   A kiválasztott borítónak ott is meg kell jelennie.
