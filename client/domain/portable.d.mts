export const PORTABLE_MAX_BYTES: number;
export interface PortableCover {
  mimeType: string;
  bytesBase64: string;
}
export interface PortableAdapter {
  read(id: number): Promise<Record<string, unknown>>;
  entries(timelineId: number): Promise<Record<string, unknown>[]>;
  cover(id: number): Promise<PortableCover | null>;
  commit(commands: Array<Record<string, unknown> & { action: string }>): Promise<number[]>;
  schema?(type: string): Promise<{ fields: Array<{ name: string; supported: boolean; writable: boolean }> }>;
}
interface PortableRecord {
  sourceId: number;
  fields: Record<string, unknown> & { DisplayName: string };
}
interface PortableOwner extends PortableRecord {
  cover: (PortableCover & { byteLength: number }) | null;
}
export interface PortableArchive {
  format: 'timeline-theories/1';
  timeline: PortableOwner & { type: 'Timeline' };
  media: Array<PortableOwner & { type: 'MediaItem' | 'BookMediaItem' }>;
  entries: Array<PortableRecord & { type: 'TimelineEntry'; fields: { MediaItem: number; Position: number } }>;
}
export interface PortableQuality {
  missing: Array<{ type: string; sourceId: number; title: string; fields: string[] }>;
  duplicates: Array<{ reason: string; sourceIds: number[]; titles: string[] }>;
}
export interface PortableImportResult {
  timelineId: number;
  timelineName: string;
  mediaIds: number[];
  entryIds: number[];
  covers: number;
}
export function exportPortable(adapter: Pick<PortableAdapter, 'read' | 'entries' | 'cover'>, timelineId: number): Promise<PortableArchive>;
export function validatePortable(archive: unknown): PortableArchive;
export function portableQuality(archive: unknown): PortableQuality;
export interface PortableScan extends PortableQuality {
  mediaCount: number;
  occurrences: number;
  mediaNames: Record<number, string>;
}
export function scanPortableQuality(adapter: Pick<PortableAdapter, 'read' | 'entries'>, timelineId: number): Promise<PortableScan>;
export function importPortable(adapter: Pick<PortableAdapter, 'read' | 'commit' | 'schema'>, archive: unknown): Promise<PortableImportResult>;
