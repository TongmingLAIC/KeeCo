import { createContext, useContext, useMemo, type ComponentType, type ReactNode } from 'react';
import type { apiRequest } from '@keeco/shared/api/client';
import type { FileEntry } from '@keeco/shared/api/types/files';
import type { FileAccessFailure } from '@keeco/shared/domain/fileAccess';

export interface FileEditorProps {
  entry: FileEntry;
  purpose: 'input' | 'file';
  onClose: () => void;
  onFailure: (message: string, access?: FileAccessFailure) => void;
  registerCloseGuard?: (guard: (() => boolean | Promise<boolean>) | undefined) => void;
  actionsContainer?: HTMLElement | null;
}

export interface FileBytesPreviewProps {
  name: string;
  mediaType: string;
  bytes: Uint8Array;
  /** Owner actions such as download; the viewer shows them among its own controls. */
  actions?: ReactNode;
  onFailure: (message: string) => void;
}

export type FileBytesPreviewResolver = (
  name: string,
  mediaType: string,
  kind: string
) => ComponentType<FileBytesPreviewProps> | undefined;

export const FileBytesPreviewContext = createContext<FileBytesPreviewResolver | null>(null);

export function useFileBytesPreview(name: string, mediaType: string, kind: string) {
  const resolve = useContext(FileBytesPreviewContext);
  return useMemo(() => resolve?.(name, mediaType, kind), [resolve, name, mediaType, kind]);
}

export interface FilePreviewPlugin {
  bytes?: FileBytesPreviewResolver;
  editor?: {
    opensDocument?: boolean;
    matches(entry: FileEntry, kind: string): boolean;
    View: ComponentType<FileEditorProps>;
  };
  branding?: Record<string, { mobileLabel?: string; tabExtensions?: readonly string[] }>;
  snapshot?: {
    kinds: readonly string[];
    opensDocument?: boolean;
    read(request: {
      apiRequest: typeof apiRequest;
      sessionId: string;
      resourceId: string;
      versionRef: string;
      operation: string;
      target?: Record<string, unknown>;
      signal?: AbortSignal;
    }): Promise<unknown>;
  };
}
