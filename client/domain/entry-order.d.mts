export type EntryOrder = 'manual' | 'story' | 'release';
interface OrderableEntry {
  id: string | number;
  position: number;
  chronologicalDate?: string;
  releaseOrderPosition?: number;
  mediaItem?: { ReleaseDate?: string; PublicationYear?: number; Year?: number } | null;
}
export function orderEntries<T extends OrderableEntry>(entries: readonly T[], order: EntryOrder): T[];
