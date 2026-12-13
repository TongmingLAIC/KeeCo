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

export function isPrivateArtifactPathSegment(segment: string): boolean {
  const name = segment.toLowerCase();
  return (
    ['.blobs', '.revisions', '.keeco-trash'].includes(name) || name.startsWith('.keeco-write-')
  );
}

export interface DesktopLocalFiles {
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
