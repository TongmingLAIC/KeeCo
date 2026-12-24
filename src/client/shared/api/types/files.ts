import type { DesktopFileDelivery } from '@keeco/contracts';
export type DesktopFileControls = {
  nativeOpen?: boolean;
  nativeDelivery?: { platform: string; actions: DesktopFileDelivery['action'][] };
};

export type FileEntry = {
  id: string;
  /** PostgreSQL catalog entries may use a historical publication alias as their id. */
  artifactId?: string;
  localFile?: true;
  localOnly?: true;
  localDigest?: string;
  name: string;
  kind: 'folder' | 'document' | 'attachment';
  mediaType: string;
  sizeBytes?: number;
  version: number | null;
  updatedAt?: string;
  preview?: string;
  parentId?: string | null;
};
