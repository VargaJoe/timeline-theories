// Only fixed protocol metadata may leave the repository adapter. Native
// messages, URLs, response headers and arbitrary exception names can contain
// credentials or private content and must never reach receipts or job results.
const errors = new Set(['SenseNetSecurityException', 'AccessDeniedException',
  'ContentTypeNotAllowedException', 'InvalidContentTypeException',
  'ContentNameAlreadyExistsException', 'NodeAlreadyExistsException', 'NodeIsOutOfDateException',
  'InvalidContentException', 'ValidationException', 'InvalidOperationException']);
const methods = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE']);
export function repositoryRejection(status, method, exceptionType) {
  const name = typeof exceptionType === 'string' && exceptionType.length <= 256 ? exceptionType.split('.').at(-1) : '';
  return { repository: { status, method: methods.has(method) ? method : 'OTHER', error: errors.has(name) ? name : 'unclassified' } };
}
export function repositoryFailureDetails(value) {
  const diagnostic = value?.details?.repository ?? value?.repository;
  if (!diagnostic || !Number.isInteger(diagnostic.status) || diagnostic.status < 400 || diagnostic.status > 599
    || ![...methods, 'OTHER'].includes(diagnostic.method) || diagnostic.error !== 'unclassified' && !errors.has(diagnostic.error)) return {};
  return { repository: { status: diagnostic.status, method: diagnostic.method, error: diagnostic.error } };
}
