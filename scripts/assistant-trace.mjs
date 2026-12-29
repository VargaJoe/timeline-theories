import { createReadStream, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [file, start, end] = process.argv.slice(2);
const first = Number(start);
const last = Number(end);
if (process.argv.length !== 5 || !Number.isSafeInteger(first) || first < 1 ||
    !Number.isSafeInteger(last) || last < first) {
  console.error('Usage: node scripts/assistant-trace.mjs <repository.jsonl> <first-call> <last-call> (inclusive)');
  process.exit(1);
}

function actionFor(path, params) {
  const endpoint = path.split('/').at(-1);
  if (/^(Get\w+|Upload|binaryhandler\.ashx)$/i.test(endpoint)) return endpoint;
  if (/\('(?:\(images\)|_images)'\)$/.test(path)) return 'Image folder lookup';
  const expand = params.get('$expand')?.split(',') ?? [];
  if (params.has('query')) {
    if (expand.includes('Actions')) return 'Actions query';
    const type = params.get('query').match(/\bTypeIs:(\w+)/)?.[1];
    return type ? type + ' query' : 'Content query';
  }
  const target = /^content\(\d+\)$/.test(endpoint) ? 'Content by ID' : 'Content by path';
  if (expand.includes('Actions')) return target + ' (actions)';
  if (expand.includes('MediaItem')) return target + ' (expanded)';
  if (params.get('$select') === 'Id,Path') return target + ' (ID and path)';
  if (params.get('$select') === 'Id') return target + ' (ID only)';
  return target;
}

const rows = new Map();
const methods = new Map();
const calls = new Set();
const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
let lineNumber = 0;
for await (const line of lines) {
  lineNumber++;
  if (!line.trim()) continue;
  const { call, route, method, path, query } = JSON.parse(line);
  if (!Number.isSafeInteger(call) || typeof route !== 'string' || typeof method !== 'string' ||
      typeof path !== 'string' || !Array.isArray(query)) {
    throw new Error('Invalid repository trace at line ' + lineNumber);
  }
  if (call < first || call > last) continue;
  calls.add(call);
  // The recorder keeps only the pathname and ordered, allowlisted query pairs.
  const params = new URLSearchParams(query);
  const url = path + (params.size ? '?' + params.toString() : '');
  const action = actionFor(path, params);
  const fields = [call, route, method, action, url];
  const key = JSON.stringify(fields);
  if (!rows.has(key)) rows.set(key, { fields, count: 0 });
  rows.get(key).count++;
  if (!methods.has(method)) methods.set(method, { count: 0, actions: new Map() });
  const summary = methods.get(method);
  summary.count++;
  summary.actions.set(action, (summary.actions.get(action) ?? 0) + 1);
}

const csv = ['call,route,method,action,sanitized_relative_url,count'];
for (const { fields, count } of [...rows.values()].sort((a, b) => a.fields[0] - b.fields[0])) {
  csv.push([...fields, count].map(value => '"' + String(value).replaceAll('"', '""') + '"').join(','));
}
const output = join(mkdtempSync(join(tmpdir(), 'assistant-trace-')), `calls-${first}-${last}.csv`);
writeFileSync(output, csv.join('\r\n') + '\r\n', 'utf8');
console.log(`Calls ${first}–${last}: ${calls.size} app calls with CMS traffic`);
for (const [method, { count, actions }] of methods) {
  console.log(`${method} ${count}`);
  for (const [action, total] of [...actions].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${total} ${action}`);
  }
}
console.log('CSV:', output);
