import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeStrictContentName, strictContentNameIssue, isStrictContentName, STRICT_CONTENT_NAME_POLICY } from '../scripts/lib/strict-content-names.mjs';

test('strict native normalization removes marks before invariant lowercase and replacement', () => {
  assert.equal(normalizeStrictContentName('Árvíztűrő TÜKÖRFÚRÓGÉP'), 'arvizturo-tukorfurogep');
  assert.equal(normalizeStrictContentName('A\u0301rvi\u0301z'), 'arviz');
  assert.equal(normalizeStrictContentName('ΟΣ ΣΟΣ'), 'οσ-σοσ');
  assert.equal(normalizeStrictContentName('İSTANBUL'), 'istanbul');
  assert.equal(normalizeStrictContentName('Æther Straße Øresund Łódź'), 'æther-straße-øresund-łodz');
  assert.equal(STRICT_CONTENT_NAME_POLICY.transliterate, false);
  assert.equal(STRICT_CONTENT_NAME_POLICY.applyCustomReplacements, false);
});

test('the whole requested name is normalized without preserving an original extension', () => {
  assert.equal(normalizeStrictContentName('A -- B.TXT'), 'a-b.txt');
  assert.equal(normalizeStrictContentName('Part One/Part Two'), 'part-one-part-two');
  assert.equal(normalizeStrictContentName(' A + B...--'), '-a-b');
  assert.equal(normalizeStrictContentName('(images)'), '(images)');
  assert.equal(normalizeStrictContentName('...'), '');
  assert.equal(normalizeStrictContentName(' \t '), '');
  assert.equal(normalizeStrictContentName(''), '');
  assert.throws(() => normalizeStrictContentName(null), TypeError);
});

test('all original unsafe characters and .NET whitespace stay forbidden', () => {
  const punctuation = '$&+\\,/:;=?@"<>#%{}|^~[]\'’`*';
  const whitespace = [' ', '\t', '\r', '\n', '\v', '\f', '\u0085', '\u00A0', '\u1680', ...Array.from({ length: 11 }, (_, i) => String.fromCharCode(0x2000 + i)), '\u2028', '\u2029', '\u202F', '\u205F', '\u3000'];
  for (const scalar of [...punctuation, ...whitespace]) {
    assert.equal(strictContentNameIssue('a' + scalar + 'b'), 'invalid_character', JSON.stringify(scalar));
    assert.equal(normalizeStrictContentName('a' + scalar + 'b'), 'a-b', JSON.stringify(scalar));
  }
  // Preserve native behavior rather than silently substituting JS's \s set.
  assert.equal(normalizeStrictContentName('a\uFEFFb'), 'a\uFEFFb');
  assert.equal(strictContentNameIssue('a\uFEFFb'), null);
});

test('empty names and excessive whole paths fail without truncation or fallback', () => {
  assert.equal(strictContentNameIssue(''), 'empty');
  assert.equal(strictContentNameIssue('name.'), 'trailing_dot');
  assert.equal(strictContentNameIssue('safe-(name)'), null);
  assert.equal(isStrictContentName('SafeName'), true, 'Valid existing casing does not force migration');
  assert.equal(isStrictContentName('Bad Name'), false);
  assert.equal(isStrictContentName(null), false);
  const parentPath = '/Root';
  assert.equal(strictContentNameIssue('a'.repeat(444), { parentPath }), null);
  assert.equal(strictContentNameIssue('a'.repeat(445), { parentPath }), 'path_too_long');
  assert.equal(normalizeStrictContentName('A'.repeat(451)).length, 451);
  assert.equal(strictContentNameIssue('a'.repeat(451)), null, 'Native leaf validation has no independent length bound');
  assert.throws(() => strictContentNameIssue('name', { parentPath: 'relative' }), TypeError);
});
