import { z } from 'zod';

/** A handle lives only for the folder opened through the desktop's native picker. */
export interface DesktopLocalFolder {
  token: string;
  name: string;
  trusted: boolean;
  /** Canonical display path of the folder selected in the native picker. */
  path?: string;
  /** Opaque grouping for open folders on the same drive or mounted volume. */
  volumeId?: string;
  isVolumeRoot?: boolean;
  parentName?: string;
}

export interface DesktopLocalFolderChoice extends DesktopLocalFolder {
  /** A previously opened directory at this location was replaced on disk. */
  replacedToken?: string;
}

export interface DesktopLocalEntry {
  name: string;
  kind: 'directory' | 'document' | 'file' | 'link';
  sizeBytes?: number;
  modifiedAt?: string;
}

export interface DesktopLocalFilePage {
  entries: DesktopLocalEntry[];
  next: { snapshot: string; offset: number } | null;
}

export type OpenDesktopManagedFile = (
  parts: string[],
  reveal: boolean
) => Promise<'opened' | 'revealed'>;

const fileStatNumber = z.string().regex(/^(0|[1-9]\d{0,19})$/);
const fileStatTime = z.string().regex(/^-?\d{1,24}$/);
/** Leave room for base64 and the envelope in the 64 KiB host-control frame. */
export const desktopOriginalChunkBytes = 32 * 1024;
/** Private host-control proof. Only the one-use selection token may reach the renderer. */
export const desktopOriginalFileSchema = z.strictObject({
  path: z.string().min(1).max(32_767),
  name: z.string().min(1).max(1024),
  parent: z.strictObject({ dev: fileStatNumber, ino: fileStatNumber }).optional(),
  pending: z.literal(true).optional(),
  scopedGrant: z
    .base64url()
    .min(1)
    .max(32 * 1024)
    .optional(),
  original: z.strictObject({
    dev: fileStatNumber,
    ino: fileStatNumber,
    size: fileStatNumber,
    mtimeNs: fileStatTime,
    ctimeNs: fileStatTime
  })
});
export type DesktopOriginalFile = z.infer<typeof desktopOriginalFileSchema>;

/** Private host-control proof derived from the authorized session folder and its file. */
export const desktopWorkspaceFileSchema = z.strictObject({
  root: z.string().min(1).max(32_767),
  dev: fileStatNumber,
  ino: fileStatNumber,
  fileDev: fileStatNumber,
  fileIno: fileStatNumber,
  size: fileStatNumber,
  mtimeNs: fileStatTime,
  ctimeNs: fileStatTime
});
export type DesktopWorkspaceFile = z.infer<typeof desktopWorkspaceFileSchema>;

export interface DesktopFileDelivery {
  action: 'open' | 'reveal' | 'share' | 'export';
  parts: string[];
  workspace?: DesktopWorkspaceFile;
}

export interface DesktopFileReceipt {
  status: 'opened' | 'revealed' | 'exported' | 'cancelled' | 'conflict' | 'changed';
}

export type DeliverDesktopManagedFile = (
  input: DesktopFileDelivery,
  authorize: (commit: () => Promise<DesktopFileReceipt>) => Promise<DesktopFileReceipt>
) => Promise<DesktopFileReceipt>;

export type DesktopFileRecord = {
  at: string;
  platform: string;
  installationId: string | null;
  callId: string;
  packageKey: string;
  packageVersion: string | null;
  operation: `file.${DesktopFileDelivery['action']}`;
  permission: 'files.read' | 'files.list';
  status: DesktopFileReceipt['status'] | 'requested' | 'failed' | 'denied' | 'unknown';
};

export function isPrivateArtifactPathSegment(segment: string): boolean {
  const name = segment.toLowerCase();
  return (
    ['.blobs', '.revisions', '.keeco-trash'].includes(name) || name.startsWith('.keeco-write-')
  );
}

export interface DesktopLocalFiles {
  /** Null only for in-memory data. Cancellation and denied disk access reject. */
  authorizeOriginal?(file: File): Promise<{ token: string } | null>;
  /** Bounded read from the live chooser handle, never an absolute path or a new document. */
  read?(
    token: string,
    segments: string[]
  ): Promise<{ bytes: Uint8Array; sizeBytes: number; modifiedAt: string }>;
  createFolder?(token: string, parts: string[], name: string): Promise<boolean>;
  revealFolder?(token: string, parts: string[]): Promise<void>;
  readonly supportsDocumentOpen?: boolean;
  listPage?(
    token: string,
    segments: string[],
    cursor?: NonNullable<DesktopLocalFilePage['next']>
  ): Promise<DesktopLocalFilePage>;
  choose(): Promise<DesktopLocalFolderChoice | null>;
  list(token: string, segments: string[]): Promise<DesktopLocalEntry[]>;
  setTrust(token: string, trusted: boolean): Promise<DesktopLocalFolder>;
  open(token: string, segments: string[]): Promise<'opened' | 'revealed'>;
  close(token: string): Promise<void>;
}
