import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { migrationManifest, validateManifest, verifyMigration, seoCandidates } from './lib/content-name-migration.mjs';
import { createNativeCmsClient } from './lib/native-cms-client.mjs';
import { prepareNativeMigration, applyNativeMigration } from './lib/native-cms-name-migration.mjs';

class CliError extends Error {}
const check = (value, message) => { if (!value) throw new CliError(message); };
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });

export function readNativeCredential(file) {
  const value = json(file);
  check(value && typeof value === 'object' && !Array.isArray(value)
    && ['ApiKey', 'Bearer'].includes(value.backendAuth)
    && typeof value.credential === 'string' && value.credential.length > 0
    && value.credential.length <= 65536 && value.credential === value.credential.trim()
    && !/[\r\n\0]/.test(value.credential) && !value.credential.startsWith('tta_'),
  'Use a native CMS credential JSON file with backendAuth ApiKey or Bearer and a credential string.');
  return { backendAuth: value.backendAuth, credential: value.credential };
}

function configuration(file) {
  const config = json(file), repository = new URL(config.repository);
  check(repository.protocol === 'https:' && repository.pathname === '/' && !repository.username
    && !repository.password && !repository.search && !repository.hash, 'CMS repository must be a credential-free HTTPS origin.');
  check(typeof config.project === 'string' && config.project.startsWith('/Root/Content/')
    && !config.project.endsWith('/') && !config.project.split('/').some(part => part === '.' || part === '..'), 'Invalid CMS project binding.');
  check(config.caFile === undefined || typeof config.caFile === 'string', 'Invalid CMS CA file.');
  // Retain optional historical manifest metadata without contacting either URL.
  // A native-only configuration needs no application endpoint or auth discovery.
  return { repository: repository.origin, project: config.project, caFile: config.caFile,
    baseUrl: config.baseUrl ?? repository.origin, authority: config.authority ?? repository.origin };
}

function options(args) {
  const [command, ...values] = args, flags = {};
  const allowed = {
    plan: ['inventory', 'config', 'out', 'ids'],
    prepare: ['manifest', 'config', 'credential-file', 'audit-dir'],
    apply: ['manifest', 'config', 'credential-file', 'audit-dir', 'approve-sha256', 'guard-module', 'guard-config'],
    verify: ['manifest', 'inventory'],
  };
  check(Object.hasOwn(allowed, command), 'Commands: plan, prepare, apply, verify.');
  check(values.length % 2 === 0, 'Use --name value options.');
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index]?.slice(2), value = values[index + 1];
    check(values[index]?.startsWith('--') && allowed[command].includes(key)
      && !Object.hasOwn(flags, key) && typeof value === 'string' && value.length > 0
      && !value.startsWith('--'), 'Unknown, duplicate or incomplete option.');
    flags[key] = value;
  }
  const required = { plan: ['inventory', 'config', 'out'], prepare: ['manifest', 'config', 'credential-file', 'audit-dir'],
    apply: ['manifest', 'config', 'credential-file', 'audit-dir', 'approve-sha256', 'guard-config'], verify: ['manifest', 'inventory'] };
  check(required[command].every(key => flags[key]), 'Missing required command option.');
  return { command, flags };
}

/** Thin native CMS adapter. Credential values are neither audit inputs nor logs.
 * External guard modules export createGuard(config) and return the shared
 * {begin} guard. Its separate private configuration receives no CMS credential. */
export async function runMigrationCli(args) {
  const { command, flags } = options(args);
  if (command === 'plan') {
    const config = configuration(flags.config);
    const manifest = migrationManifest(json(flags.inventory), config, { targetIds: flags.ids ? flags.ids.split(',').map(Number) : undefined });
    fs.mkdirSync(flags.out, { recursive: false });
    save(path.join(flags.out, 'manifest.json'), manifest);
    save(path.join(flags.out, 'seo-candidates.private.json'), { candidates: seoCandidates(manifest), deployment: 'Candidate list only; not installed.' });
    const columns = ['id', 'type', 'oldName', 'newName', 'oldPath', 'newPath', 'directRename'];
    fs.writeFileSync(path.join(flags.out, 'old-to-new.tsv'), columns.join('\t') + '\n'
      + manifest.pathMap.map(row => columns.map(key => JSON.stringify(row[key])).join('\t')).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
    return { sha256: manifest.sha256, directRenames: manifest.changes.length, affectedPaths: manifest.pathMap.length, repositoryWrites: 0, output: path.resolve(flags.out) };
  }
  if (command === 'verify') return verifyMigration(json(flags.manifest), json(flags.inventory));
  const manifest = validateManifest(json(flags.manifest)), config = configuration(flags.config);
  check(config.repository === manifest.binding.repository && config.project === manifest.binding.project, 'Native CMS binding differs from manifest.');
  const guardModule = flags['guard-module'] ?? fileURLToPath(new URL('./lib/native-cms-write-guard.mjs', import.meta.url));
  if (command === 'apply') {
    check(flags['approve-sha256'] === manifest.sha256, 'Explicit approval must match the reviewed manifest SHA256.');
    check(path.isAbsolute(guardModule) && ['.mjs', '.js', '.cjs'].includes(path.extname(guardModule)), 'Guard module must be an absolute local JavaScript path.');
  }
  const nativeCredential = readNativeCredential(flags['credential-file']);
  const cms = createNativeCmsClient({ repository: config.repository, project: config.project, caFile: config.caFile, ...nativeCredential });
  const auditDir = path.resolve(flags['audit-dir']);
  if (command === 'prepare') return prepareNativeMigration({ manifest, cms, auditDir });
  const module = await import(pathToFileURL(guardModule).href);
  check(typeof module.createGuard === 'function', 'Guard module must export createGuard.');
  const guard = await module.createGuard(json(flags['guard-config']));
  check(guard && typeof guard.begin === 'function', 'A shared-write guard is required.');
  return applyNativeMigration({ manifest, cms, auditDir, guard, approveSha256: flags['approve-sha256'] });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMigrationCli(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Native/guard/JSON exceptions may contain private input. Only our static
    // validation messages are safe for the console; detailed audit stays private.
    console.error(JSON.stringify({ ok: false, code: 'native_cms_migration_failed',
      message: error instanceof CliError ? error.message : 'Native CMS migration stopped. Inspect the private audit; preserve any existing intent before resuming.' }));
    process.exitCode = 1;
  });
}
