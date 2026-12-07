/**
 * Pure migration helper for the pinned SenseNet CharReplacement naming policy:
 * RemoveDiacritics=true, Lowercase=true, Transliterate=false,
 * ApplyCustomReplacements=false, ReplacementChar='-'.
 * Matches GetNameFromDisplayName(name), with no original extension argument.
 * Existing Name PATCHes must supply this result; the e38 OData creation-only
 * conversion does not normalize an existing content's explicit Name update.
 */
export const STRICT_CONTENT_NAME_POLICY = Object.freeze({
  version: 'sensenet-e38-strict-v1',
  sourceRevision: 'e38ad20d5421365b895060eddad84d1dca165fa5',
  removeDiacritics: true, lowercase: true, transliterate: false,
  applyCustomReplacements: false, replacementChar: '-',
  invalidNameCharsPattern: "[\\$&\\+\\\\,/:;=?@\"<>\\#%{}|^~\\[\\u005D\\x27’`\\*\\t\\r\\n\\s]",
});

// .NET Regex \s / Char.IsWhiteSpace differs from JavaScript \s: NEL is included,
// BOM is excluded. Preserve the actual server set instead of using JS \s.
const whitespace = '\\u0009-\\u000D\\u0085\\u0020\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000';
const forbiddenSource = '[\\$&\\+\\\\,/:;=?@"<>\\#%{}|^~\\[\\u005D\\x27’`\\*' + whitespace + ']';
const forbidden = new RegExp(forbiddenSource);
const forbiddenAll = new RegExp(forbiddenSource, 'g');

export function normalizeStrictContentName(name) {
  if (typeof name !== 'string') throw new TypeError('Content name must be a string');
  const withoutMarks = name.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
  // .NET invariant casing is not the contextual Greek-final-sigma conversion
  // performed by JS on a whole string. Casing one Unicode scalar at a time
  // preserves the native sigma behavior after canonical mark removal.
  const lowercase = Array.from(withoutMarks, scalar => scalar.toLowerCase()).join('');
  return lowercase.replace(forbiddenAll, '-').replace(/--+/g, '-').replace(/[.-]+$/, '');
}

/** Native leaf-name checks plus an optional explicit whole-path length bound.
 * No truncation, fallback name, collision suffix, alias, or mutation is performed.
 * parentPath is used only for the length calculation, not ancestor validation.
 */
export function strictContentNameIssue(name, { parentPath, maxPathLength = 450 } = {}) {
  if (typeof name !== 'string') throw new TypeError('Content name must be a string');
  if (!name.length) return 'empty';
  if (forbidden.test(name)) return 'invalid_character';
  if (name.endsWith('.')) return 'trailing_dot';
  if (parentPath !== undefined) {
    if (typeof parentPath !== 'string' || !parentPath.startsWith('/') || parentPath.endsWith('/')) throw new TypeError('Parent path must be an absolute path without a trailing slash');
    if (!Number.isSafeInteger(maxPathLength) || maxPathLength < 1) throw new TypeError('Maximum path length must be a positive integer');
    // Both .NET String.Length and JS length count UTF-16 code units.
    if (parentPath.length + 1 + name.length > maxPathLength) return 'path_too_long';
  }
  return null;
}

export function isStrictContentName(name, options) {
  return typeof name === 'string' && strictContentNameIssue(name, options) === null;
}
