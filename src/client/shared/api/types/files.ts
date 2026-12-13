export type FileEntry = {
  id: string;
  /** PostgreSQL catalog entries may use a historical publication alias as their id. */
  artifactId?: string;
  localFile?: true;
  localOnly?: true;
  name: string;
  kind: 'folder' | 'document' | 'attachment';
  mediaType: string;
  sizeBytes?: number;
  version: number | null;
  updatedAt?: string;
  preview?: string;
  parentId?: string | null;
};
