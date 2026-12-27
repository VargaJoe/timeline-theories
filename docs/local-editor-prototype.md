# SNAuth editor

The standard editor uses SN Client for routine content operations
on writable SNAuth profiles, including profiles that discover SNAuth at runtime.
Set `VITE_SN_CLIENT_EDITOR=false` at build time to use coordinated writes.
Read-only and IdentityServer profiles never enable direct writes.

Use the direct path for a single editor. Two tabs saving different fields
preserve both changes. Two tabs overwriting the same field can lose the
earlier edit. Keep the coordinated editor for multi-user deployments until
the target repository has an atomic conflict strategy.

| Action | Expected write |
| --- | --- |
| Create a timeline or add a selected library item | One SDK POST |
| Edit timeline fields or entry fields | One SDK PATCH with changed fields |
| Create or edit media and books | One SDK POST or PATCH |
| Save an order | One PATCH per changed Position, zero writes without a reorder |
| Delete a timeline or an entry | One target GET, then SDK DeleteBatch with permanent=false |
| Delete media | Target GET, one reference query, then DeleteBatch if unused |
| Upload a media original | Target GET and one SDK binary upload to CoverImageBin |
| Import, bulk updates, generated sizes and composite publication | Coordinated workflow |

## Which operations read snapshots?

An ordinary SN Client GET never asks for an application revision. The visitor
pages and ZIP export use `displayRepository.reader`. The editor selects
`coordinatedReader` only for the coordinated profile. Its timeline header,
media editor and expanded entries use revisions for the later planned writes.
The application API also keeps full snapshots for agent clients and recovery.

- ZIP export reads a header and one expanded entry query per page. Repeated
  occurrences share a cover download for the duration of the export. External
  covers use the gateway. An export error leaves the editor open.
- Import reads the occurrence names and IDs, then checks the target timeline,
  referenced media and matched occurrences in batches before and after review.
  The private plan retains the approved revisions and bytes until execution.
- Bulk metadata preview reads each selected ID once. The provider lookup,
  displayed current fields and expected revision use the same response.
  Import and bulk preview send `includeImages: false` to `POST /snapshots`.
  This skips binary size and presentation reads. The active selection still
  contributes to the same revision. Omitting the flag keeps the full response.
- Image editing loads the recipe and draft list together after checking
  capabilities. Publication verifies selected sources and reads back the owner
  before acknowledging the change. Recovery retains the original operation ID.

## Local verification

The direct editor assumes the editor can see the entire project. The media
reference query includes hidden entries and runs with the signed-in user's
permissions. For editors with restricted visibility, use the coordinated
profile with its project-wide inventory. The CMS handles subtree deletion.
Reordering writes up to four positions at once. If a group fails, reload
the current order before continuing. Successful positions may already be saved.

Media originals are available on the detail page. Open **Manage image sizes**
to regenerate published copies after replacing an original. The stock book
schema requires a positive series number and a publication year from 1000 to 2100.

Use the regular timeline list, enable **Edit mode**, create a test timeline
and edit its title and description. Open **Edit images** only for image work.
Add an entry from the media picker, edit its notes, reload and verify its
date is unchanged. Clear the notes and date, reload, then delete the entry.
Check the browser network panel for the operations above. Login, permission
checks, editor initialization and navigation to a new page are separate
from the write. A cross-origin OPTIONS request can precede each write.

The local repository ignores a JSON null for a DateTime field. Clearing an
entry date sends the CMS minimum instant (`0001-01-01T00:00:00Z`) and the
editor treats this value as empty. That exact instant cannot represent a
historical event in this editor. An unchanged date stays out of the PATCH.
If the server returns a different date, the editor asks for verification.

For a ZIP round trip, export the test timeline, edit the Notes column in
`timeline_data.tsv`, import the archive and reload. Check the occurrence name,
date and edited notes. Use isolated media if the archive includes cover bytes.
Run `node --test tests/exchange.test.mjs tests/snapshot-latency.test.mjs` and
`npm run test:parity` for batch, import, approval and retry checks. With the
local stock stack running, `npm run test:api` tests the agent API against its
own disposable fixtures.

Run `node --test tests/sn-editor.test.mjs tests/sn-cover.test.mjs` for the HTTP-boundary checks.
They use the real SDK with an in-memory transport. Test the actual environment
with SNAuth and a disposable timeline. For the coordinated browser suites,
set `VITE_SN_CLIENT_EDITOR=false` in the local root .env and recreate the app
container. Remove the override and recreate it again for the direct path.
