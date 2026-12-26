# SNAuth editor

The standard editor uses SN Client for individual field changes and creation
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
| Delete a timeline or entry, save a new order, import, edit media or images | Coordinated workflow |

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

Run `node --test tests/sn-editor.test.mjs` for the HTTP-boundary checks.
They use the real SDK with an in-memory transport. Test the actual environment
with SNAuth and a disposable timeline. For the coordinated browser suites,
set `VITE_SN_CLIENT_EDITOR=false` in the local root .env and recreate the app
container. Remove the override and recreate it again for the direct path.
