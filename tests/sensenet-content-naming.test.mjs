import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const override = readFileSync(new URL('../deployment/sensenet-content-naming-compatibility.yaml', import.meta.url), 'utf8');
const policyLine = override.match(/^      sensenet__contentNaming__InvalidNameCharsPattern: '([^\r\n]+)'$/m);
assert.ok(policyLine, 'The ECM override must contain one literal naming expression');
const corrected = policyLine[1].replaceAll("''", "'");
// Exact production policy observed on 2026-12-07; no credentials or other ENV.
const original = "[\\$&\\+\\\\,/:;=?@\"<>\\#%{}|^~\\[\\u005D\\x27’`\\*\\t\\r\\n\\s]";
const originalName = new RegExp(original), correctedName = new RegExp(corrected);
// RepositoryPath removes the slash prohibition when deriving the path policy.
const originalPath = new RegExp(original.replaceAll('/', ''));
const correctedPath = new RegExp(corrected.replaceAll('/', ''));

test('the compatibility policy permits only ASCII space beyond the original policy', () => {
  const nameChanges = [], pathChanges = [];
  for (let code = 0; code <= 0xffff; code++) {
    const value = String.fromCharCode(code);
    if (originalName.test(value) !== correctedName.test(value)) nameChanges.push(code);
    if (originalPath.test(value) !== correctedPath.test(value)) pathChanges.push(code);
  }
  assert.deepEqual(nameChanges, [0x20]);
  assert.deepEqual(pathChanges, [0x20]);
  assert.equal(correctedName.test(' '), false);
});

test('existing space-containing paths pass the character check and unsafe characters remain forbidden', () => {
  const owner = '/Root/Content/timelines/Timelines/Alien - Predator - Blade Runner Shared Universe';
  assert.equal(originalPath.test(owner + '/(images)'), true);
  assert.equal(correctedPath.test(owner + '/(images)'), false);
  assert.equal(correctedPath.test(owner + '/(images)/fd9ff3df-a1f7-42a6-baaa-a6045758db04'), false);
  for (const value of ['\t', '\r', '\n', '\v', '\f', '\u00a0', '\u2028', '\u2029', '$', '&', '+', '\\', ',', ':', ';', '=', '?', '@', '"', '<', '>', '#', '%', '{', '}', '|', '^', '~', '[', ']', "'", '’', '`', '*']) {
    assert.equal(correctedName.test(value), true, JSON.stringify(value));
    assert.equal(correctedPath.test(owner + '/' + value), true, JSON.stringify(value));
  }
  assert.equal(correctedName.test('/'), true);
  assert.equal(correctedPath.test('/Root/valid-name/(images)'), false);
});

test('normalization preserves internal spaces while still replacing forbidden characters', () => {
  assert.equal('Alien - Predator'.toLowerCase().replace(new RegExp(corrected, 'g'), '-'), 'alien - predator');
  assert.equal('bad\tname#'.replace(new RegExp(corrected, 'g'), '-'), 'bad-name-');
  assert.equal('safe-(images)'.replace(new RegExp(corrected, 'g'), '-'), 'safe-(images)');
});
