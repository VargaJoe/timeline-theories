export interface CatalogAdapter {
  read(id: number): Promise<Record<string, unknown>>;
  entries(timelineId: number): Promise<Record<string, unknown>[]>;
  commit(commands: Array<Record<string, unknown> & { action: string }>): Promise<number[]>;
}
export interface CatalogTags {
  tags: string[];
  links: number[];
  legacy: string;
}
export function readCatalogTags(raw: unknown): CatalogTags;
export function updateCatalogTags(adapter: Pick<CatalogAdapter, 'read' | 'commit'>, timelineId: number,
  changes: { tags?: string[]; links?: number[]; expectedRevision?: string }): Promise<CatalogTags>;
export function cloneTimeline(adapter: CatalogAdapter, timelineId: number,
  options: { title: string; skipOptional?: boolean }): Promise<{ timelineId: number; entryIds: number[]; skipped: number }>;
export function bulkUpdateEntries(adapter: CatalogAdapter, timelineId: number, entryIds: number[],
  fields: { ArcGroup?: string; IsOptional?: boolean }): Promise<number[]>;
