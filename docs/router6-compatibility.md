# React 17 and React Router 6 compatibility

The client uses React 17 because its active MUI 4 SenseNet authentication
providers require that generation. React Router DOM 7 requires React 18 or
newer. The client therefore pins genuine React Router DOM 6.30.6, React Router
6.30.6 and `@remix-run/router` 1.23.4; it does not change peer metadata or bypass
peer dependency checks to claim compatibility.

`client/scripts/router6-security-backport.mjs` applies narrowly adapted MIT
upstream fixes at installation:

- [PR 15423](https://github.com/remix-run/react-router/pull/15423) replaces
  polynomial trailing-slash cleanup with a linear reverse scan for ordinary
  matches, splat bases and normalization. The equivalent direct cleanup in v6
  relative-path resolution also uses that helper.
- [PR 15176](https://github.com/remix-run/react-router/pull/15176) normalizes
  mixed slash/backslash separators and consistently recognizes protocol-relative
  navigation destinations. DOM links still preserve intentional external URLs;
  same-origin absolute destinations still become local paths. Encoded path
  separators are not decoded by this normalization.
- The [PR 15446](https://github.com/remix-run/react-router/pull/15446)
  `resolvePath` change additionally treats a single leading backslash as a local
  root separator. The broader v7 navigation-origin validation is not backported.

The patch covers all executable `@remix-run/router` distributions (ESM, CJS and
both UMD builds), plus React Router DOM's ESM entry and both UMD builds selected
by its CJS dispatcher. Package metadata, original bytes and resulting bytes are
SHA-256 pinned. All files are preflighted before mutation. Unknown versions,
metadata edits and tampered distributions fail installation/build; repeat runs
only accept the exact patched bytes. Build scripts use `--verify`, so skipping
install scripts cannot silently build the unpatched dependency. Original source
maps remain upstream artifacts; the patch changes executable JavaScript only.

This is a local backport, not an upstream v6 security release. **npm audit still
reports advisory version ranges.** In particular:

- [GHSA-x8j4-g9rr-8j87](https://github.com/advisories/GHSA-x8j4-g9rr-8j87)
  affects browser route matching and is covered by the linear-cleanup backport.
- [GHSA-wrjc-x8rr-h8h6](https://github.com/advisories/GHSA-wrjc-x8rr-h8h6)
  concerns mixed-separator browser navigation. The bounded normalization backport
  handles mixed leading separator pairs and single leading backslashes. It is
  not a replacement for v7's complete navigation-origin policy: dynamic route
  values are encoded by the shared `client/routeSegment.mjs` helper after the
  app's fixed route prefixes. This covers creation, entry return navigation,
  timeline-list links, media-list navigation and timeline-detail links. A source
  guard reviews these ten actual dynamic destination expressions, and runtime
  tests exercise their real templates with separator/traversal/control/encoded
  payloads against the installed Router. Pure `.`/`..` names retain normal URL
  dot-segment semantics and stay local; they are not external destinations.
  Do not pass an untrusted full destination directly to `Link` or `useNavigate`.
- [GHSA-337j-9hxr-rhxg](https://github.com/advisories/GHSA-337j-9hxr-rhxg)
  concerns SSR error hydration. The advisory explicitly excludes Declarative
  Mode; this app uses `BrowserRouter`/`Routes` without SSR hydration.
- [GHSA-7m2v-44vx-v55w](https://github.com/advisories/GHSA-7m2v-44vx-v55w)
  concerns attacker-controlled Data/Framework/RSC `redirect()` destinations.
  This app uses none of those modes or router `redirect()` destinations. This
  broader navigation-origin validation is not part of this backport; only its
  single-leading-backslash path-normalization change is included.

Run the focused checks with `node --test tests/router6-security-backport.test.mjs`.
They exercise the actual imported runtime distributions, malicious long paths in
an independently timed child process, ordinary/root/splat/encoded/case-sensitive
matches, DOM link behavior in both CJS modes, idempotency and preflight failures.
They also enforce shared segment encoding at the actual dynamic navigation
callsites and check same-origin routing, containment of hostile encoded
separators, and ordinary name round-trips. Router 6's existing special handling
of literal `%2F` in decoded parameters is preserved.
The dependency migration to an upstream supported patched major remains a
separate React/MUI/authentication migration; remove this backport when that
migration is implemented and verified.

## Install failure and local verification

Netlify deploy `6b15c7b3fce9a0461e70c65d` at commit `e54b4e97`
failed with `ERESOLVE`: Router DOM 7.18.7 requires React >=18, whereas
the client uses React 17.0.2. The incompatible upgrade came from #68.
Only its client Router dependency changes are reverted here; the later
DOMPurify, cross-spawn and node-forge updates remain.

From the repository root, using the existing ignored `.env`:

```powershell
docker compose -f compose.local.yaml up -d --build
docker compose -f compose.local.yaml run --rm --no-deps -T app npm --prefix client ci --no-audit --no-fund
docker compose -f compose.local.yaml run --rm --no-deps -T app npm --prefix client run build
```

The client install performs standard peer dependency validation. The local
Docker image no longer passes `--legacy-peer-deps` for the client.

Magyar kézi ellenőrzés:

1. A PR preview-n nyisd meg a timeline-listát, egy részletoldalt és a médialistát;
   a linkek és a visszanavigálás működjenek, a képek jelenjenek meg.
2. Helyben a meglévő tesztfiókkal ellenőrizd az OIDC belépést és a visszatérést
   a timeline-listára. Eredeti tartalom módosítása nem szükséges.
3. Merge után a Netlify naplóban az npm install és a build is legyen sikeres.
   Az éles publikálás továbbra is Joe döntése.

## Acceptance, December 6

The final Docker suite passed **583/583**, including eight focused install,
matching and actual-destination regressions. Docker lint and all three build
modes passed. The real local reader completed OIDC login/callback and opened a
timeline; Visitor list/detail/back/media navigation passed. That focused run
recorded zero page errors, repository writes and HasPermission calls, and its
reader screenshot was inspected.

Evidence is retained under `deployment/.local/cover-publication-recovery/`:
`router-acceptance-full-tests.log`, `router-final-builds-lint.log`, and
`router-browser-read-report.json`.

A separate broader existing browser harness passed its first six Visitor and
injected 404/401/403 checks, then timed out waiting for the unavailable status
after an injected startup 500. That full harness is **not** claimed as passed;
its report is `deployment/.local/browser-smoke/80cce7fd-b23d-479d-acc7-b51e2e322e4d/report.json`.
Its own fixtures were removed and the repository returned to 3018 records.
The startup-500 error-state observation remains a separate follow-up; this PR
fixes the dependency installation and routing compatibility boundary.
