export function fetchPermissionRows(
  load: (signal: AbortSignal) => Promise<{ d: { results: Record<string, unknown>[] } }>,
  timeoutMs?: number,
): Promise<Record<string, unknown>[]>;
