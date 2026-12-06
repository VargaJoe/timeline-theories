import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// React 17 is required by the existing MUI 4 authentication providers. Keep
// genuine v6 peer support, and backport the small runtime fixes instead of
// making npm accept the incompatible v7 React >=18 peer requirement.
// Sources: remix-run/react-router PRs #15423, #15176 and #15446 (MIT).
const trailingSlashHelper = `// Linear trailing-slash cleanup, backported from upstream PR #15423.
function removeTrailingSlash(path, minLength = 0) {
  let end = path.length;
  while (end > minLength && path.charCodeAt(end - 1) === 47) end--;
  return end === path.length ? path : path.slice(0, end);
}
const normalizePathname = pathname => removeTrailingSlash(pathname).replace(/^\\/*/, "/");`;

const routerReplacements = [
  [String.raw`let pathnameBase = matchedPathname.replace(/(.)\/+$/, "$1");`, 'let pathnameBase = removeTrailingSlash(matchedPathname, 1);'],
  [String.raw`pathnameBase = matchedPathname.slice(0, matchedPathname.length - splatValue.length).replace(/(.)\/+$/, "$1");`, 'pathnameBase = removeTrailingSlash(matchedPathname.slice(0, matchedPathname.length - splatValue.length), 1);'],
  [String.raw`const normalizePathname = pathname => pathname.replace(/\/+$/, "").replace(/^\/*/, "/");`, trailingSlashHelper],
  // v6 still has this direct cleanup where v7 uses its shared helper.
  [String.raw`let segments = fromPathname.replace(/\/+$/, "").split("/");`, 'let segments = removeTrailingSlash(fromPathname).split("/");'],
  [String.raw`const removeDoubleSlashes = path => path.replace(/\/\/+/g, "/");`, String.raw`const removeDoubleSlashes = path => path.replace(/[\\/]{2,}/g, "/");`],
  [String.raw`const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;`, String.raw`const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;`],
  [String.raw`let url = normalizedLocation.startsWith("//") ? new URL(currentUrl.protocol + normalizedLocation) : new URL(normalizedLocation);`, String.raw`let url = /^[\\/]{2}/.test(normalizedLocation) ? new URL(currentUrl.protocol + normalizedLocation.replace(/\\/g, "/")) : new URL(normalizedLocation);`],
  // PR #15446 also treats one leading backslash as a local root separator.
  [String.raw`if (toPathname.startsWith("/")) {`, String.raw`if (toPathname.startsWith("/") || toPathname.startsWith("\\")) {`],
];

const domReplacements = [
  [String.raw`const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;`, String.raw`const ABSOLUTE_URL_REGEX = /^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i;`],
  [String.raw`let targetUrl = to.startsWith("//") ? new URL(currentUrl.protocol + to) : new URL(to);`, String.raw`let targetUrl = /^[\\/]{2}/.test(to) ? new URL(currentUrl.protocol + to.replace(/\\/g, "/")) : new URL(to);`],
];

const domMinReplacements = [
  [String.raw`U=/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i`, String.raw`U=/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i`],
  [String.raw`t=p.startsWith("//")?new URL(e.protocol+p):new URL(p)`, String.raw`t=/^[\\/]{2}/.test(p)?new URL(e.protocol+p.replace(/\\/g,"/")):new URL(p)`],
];

const routerMinReplacements = [
  [String.raw`s=i.replace(/(.)\/+$/,"$1")`, 's=ttRouterTrailingSlash(i,1)'],
  [String.raw`s=i.slice(0,i.length-e.length).replace(/(.)\/+$/,"$1")`, 's=ttRouterTrailingSlash(i.slice(0,i.length-e.length),1)'],
  [String.raw`function C(e,t){let r=t.replace(/\/+$/,"").split("/");`, 'function ttRouterTrailingSlash(e,t=0){let r=e.length;while(r>t&&e.charCodeAt(r-1)===47)r--;return r===e.length?e:e.slice(0,r)}function C(e,t){let r=ttRouterTrailingSlash(t).split("/");'],
  [String.raw`z=e=>e.replace(/\/+$/,"").replace(/^\/*/,"/")`, String.raw`z=e=>ttRouterTrailingSlash(e).replace(/^\/*/,"/")`],
  [String.raw`I=e=>e.replace(/\/\/+/g,"/")`, String.raw`I=e=>e.replace(/[\\/]{2,}/g,"/")`],
  [String.raw`ne=/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i`, String.raw`ne=/^(?:[a-z][a-z0-9+.-]*:|[\\/]{2})/i`],
  [String.raw`o=a.startsWith("//")?new URL(t.protocol+a):new URL(a)`, String.raw`o=/^[\\/]{2}/.test(a)?new URL(t.protocol+a.replace(/\\/g,"/")):new URL(a)`],
  [String.raw`r=a.startsWith("/")?C(a.substring(1),"/"):C(a,t)`, String.raw`r=a.startsWith("/")||a.startsWith("\\")?C(a.substring(1),"/"):C(a,t)`],
];

export const router6Packages = Object.freeze({
  '@remix-run/router': '1.23.4',
  'react-router': '6.30.6',
  'react-router-dom': '6.30.6',
});

const packageHashes = {
  '@remix-run/router': '6c3f0c8169df5475e874dd481e696ca778c6536ddca0279a62ccaab83ad23a8f',
  'react-router': '393437d196e182fdd0f2cf9b12079ba9d4a2ad6e98bb5eec1782ac781e0c9293',
  'react-router-dom': 'ba5ba28ce64a1d51001cb3eb0fc842d35f9950ee550d8c587a6b6ce9ee6057a2',
};

// These hashes cover registry bytes, including license headers. Unknown package
// revisions, partial patches, and subsequent edits must fail instead of guessing.
export const router6BackportTargets = [
  { file: '@remix-run/router/dist/router.js', original: 'b99ec1f525cbbdc424746b09746a1030e3810e00011d1997f8376fddf31ced14', patched: '7555f03d269dd7dd3500bbabe80466cccbb4b8e9cccf444170ab733993b231bb', replacements: routerReplacements },
  { file: '@remix-run/router/dist/router.cjs.js', original: 'd005b6a787a24216fb84257d1dd91572a06e596680e370395775e9b94b7295bd', patched: 'de21fa5f6bafe93acaf9f401c35ce6dcae9ec673bce97e898b86cfe91a0c978a', replacements: routerReplacements },
  { file: '@remix-run/router/dist/router.umd.js', original: 'ac1e501f330c5629dc64e449dfeb56a6d215a948f1a365d33716463075e72c22', patched: 'a96f3343774f35dc8c902280eb2b3dbcc85717f6aaaa46426016b0b1b0afa5cc', replacements: routerReplacements },
  { file: '@remix-run/router/dist/router.umd.min.js', original: '89e7bfb10f2a28422a47e3927adab76a95c27875fc99ced8c83e316e04127178', patched: '9a145179fe7684a055356b29660a0a6f4c71ad027e8ee4b98bc7b93ab604bd7e', replacements: routerMinReplacements },
  { file: 'react-router-dom/dist/index.js', original: '4a4a81271d6ace4b1717635602f59150b1905fe1152b05c01b4bf62f501ae48e', patched: 'b794a8e99419903cd81233067db7a8626c849c0ddca362178d54c197b2161b26', replacements: domReplacements },
  { file: 'react-router-dom/dist/umd/react-router-dom.development.js', original: '2bbe76a6aa6a1a755d142e16ae580970c359b565910a04826f37f7cb9da49bff', patched: 'dbcf7e7d1f7005f6723a86979c7ddf923fd48405cf8ada1d0aa24f384059921e', replacements: domReplacements },
  { file: 'react-router-dom/dist/umd/react-router-dom.production.min.js', original: '4ede375f044b2fded3a4890973ab965404ce8a48e8c7870f0c832db09ca30507', patched: '2e3e7c5a8528715210957cc4712847dc1b71c5b92ef0b00a5add2b5d5df97525', replacements: domMinReplacements },
];

export function transformRouter6Distribution(source, target) {
  let result = source;
  for (const [before, after] of target.replacements) {
    if (result.split(before).length !== 2) throw new Error(`Unexpected patch context: ${target.file}`);
    result = result.replace(before, () => after);
  }
  return result;
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

export async function applyRouter6SecurityBackport(clientRoot = fileURLToPath(new URL('../', import.meta.url)), { check = false } = {}) {
  const modules = path.join(clientRoot, 'node_modules');
  for (const [name, version] of Object.entries(router6Packages)) {
    const metadata = await readFile(path.join(modules, name, 'package.json'), 'utf8');
    const installed = JSON.parse(metadata);
    if (installed.name !== name || installed.version !== version) throw new Error(`Router security backport requires ${name}@${version}`);
    if (sha256(metadata) !== packageHashes[name]) throw new Error(`Unrecognized router package metadata: ${name}`);
  }

  // Complete preflight before writing anything. A partially interrupted write is
  // rejected by the next install/build rather than accepted as already patched.
  const changes = [];
  for (const target of router6BackportTargets) {
    const location = path.join(modules, target.file);
    const source = await readFile(location, 'utf8');
    const hash = sha256(source);
    if (hash === target.patched) continue;
    if (hash !== target.original) throw new Error(`Unrecognized router distribution: ${target.file}`);
    if (check) throw new Error(`Router security backport has not been applied: ${target.file}`);
    const replacement = transformRouter6Distribution(source, target);
    if (sha256(replacement) !== target.patched) throw new Error(`Router backport output mismatch: ${target.file}`);
    changes.push({ location, replacement });
  }
  for (const { location, replacement } of changes) await writeFile(location, replacement, 'utf8');
  return { changed: changes.length, checked: router6BackportTargets.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some(argument => argument !== '--verify')) throw new Error('Usage: node scripts/router6-security-backport.mjs [--verify]');
    const result = await applyRouter6SecurityBackport(undefined, { check: process.argv.includes('--verify') });
    console.log(`Router 6 security backport verified (${result.checked} distributions, ${result.changed} updated).`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
