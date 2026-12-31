import type { PortableAdapter, PortableScan } from './portable.mjs';

type Reader = Pick<PortableAdapter, 'read' | 'entries' | 'schema'> & { readMany?(ids: number[]): Promise<Record<string, unknown>[]> };
type Writer = Reader & Pick<PortableAdapter, 'commit'>;

export interface MaintenanceEntry {
  entryId: number;
  title: string;
  position: number | null;
  mediaId: number | null;
}

export interface MaintenanceScan extends PortableScan {
  entries: MaintenanceEntry[];
  broken: Array<MaintenanceEntry & {
    reason: 'missing' | 'invalid' | 'unavailable';
    repairable: boolean;
  }>;
}

export interface MaintenanceFields {
  EntryLabel?: string;
  Importance?: string;
  IsOptional?: boolean;
  ArcGroup?: string;
}

export type MaintenanceRequest =
  | { kind: 'consolidate'; sourceId: number; targetId: number }
  | { kind: 'repair'; entryIds: number[]; targetId: number }
  | { kind: 'bulk'; entryIds: number[]; fields: MaintenanceFields };

export interface MaintenancePreview {
  timelineId: number;
  timelineRevision: string;
  request: MaintenanceRequest;
  sourceRevision: string | null;
  targetRevision: string | null;
  targetTitle: string | null;
  changes: Array<MaintenanceEntry & {
    revision: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }>;
}

export function scanMaintenance(site: Reader, timelineId: number): Promise<MaintenanceScan>;
export function previewMaintenance(site: Reader, timelineId: number, request: MaintenanceRequest): Promise<MaintenancePreview>;
export function applyMaintenance(site: Writer, preview: MaintenancePreview): Promise<number[]>;
