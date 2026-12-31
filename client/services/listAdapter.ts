import { captureOperationContext } from './displayRepository';
import { acknowledgeNativeCommands, applyNativeCommands, nativeResponse, nativeCoverPayload, nativeRequest, nativeSnapshot, nativeSnapshots, type NativeSnapshot, type NativeCommand } from './nativeApi';

type Page = { items: NativeSnapshot[]; page: { nextSkip: number | null } };
export function listAdapter() {
  const check = captureOperationContext();
  const read = async (id: number) => {
    check();
    const row = await nativeSnapshot(id, { refresh: true });
    check();
    return row;
  };
  async function entries(timelineId: number) {
    const rows: NativeSnapshot[] = [];
    let skip = 0;
    for (;;) {
      check();
      const page = await nativeRequest<Page>(`/entries?timelineId=${timelineId}&includeHidden=true&top=100&skip=${skip}`);
      check();
      rows.push(...page.items);
      const next = page.page.nextSkip;
      if (next === null) return rows;
      if (!Number.isSafeInteger(next) || next <= skip) throw new Error('Invalid continuation.');
      skip = next;
    }
  }
  async function commit(commands: NativeCommand[]) {
    check();
    const result = await applyNativeCommands(commands, check);
    check();
    if (!result.ok || result.completed.length !== commands.length) throw new Error('Incomplete change. Check saved items before retrying.');
    const ids = result.completed.map(item => {
      const id = item.result.id;
      if (!id || !Number.isSafeInteger(id)) throw new Error('Missing receipt. Check saved items before retrying.');
      return id;
    });
    acknowledgeNativeCommands(commands);
    return ids;
  }
  async function schema(type: string) {
    check();
    return nativeRequest<{ fields: Array<{ name: string; supported: boolean; writable: boolean }> }>('/schemas/' + type);
  }
  async function cover(id: number) {
    check();
    const response = await nativeResponse('/content/' + id + '/cover');
    const payload = await nativeCoverPayload(await response.blob());
    check();
    return payload;
  }
  async function readMany(ids: number[]) {
    check();
    const rows = await nativeSnapshots(ids, { includeImages: false });
    check();
    return rows;
  }
  return { read, readMany, entries, commit, schema, cover };
}
