import type { ComponentType, ReactNode } from 'react';
import type { FileEntry, DesktopFileControls } from '../api/types/files';
import { optionalContribution } from './discovery';

export interface DocumentActions {
  NewDocumentButton: ComponentType<{
    subtle?: boolean;
    folderLabel?: string;
    renderTrigger?: (showDialog: () => void) => ReactNode;
    placeInFolder?: (entry: FileEntry) => Promise<FileEntry>;
    onOpen(entry: FileEntry): boolean | Promise<boolean>;
  }>;
  downloadFileEntry(entry: FileEntry, signal?: AbortSignal, requestKey?: string): Promise<void>;
}
export type NativeFileMenuItem =
  { type: 'divider' } | { key: string; label: ReactNode; disabled?: boolean; onClick(): void };

type NativeActions = (directory?: DesktopFileControls | null) => {
  enabled: boolean;
  menu(entry?: FileEntry): NativeFileMenuItem[];
  feedback: ReactNode;
  dialog: ReactNode;
};
export const useNativeFileActions =
  optionalContribution<NativeActions>(
    'workspace.fileActions',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/workspace.fileActions.ts',
      { eager: true, import: 'default' }
    )
  ) ?? (() => undefined);
export const documentActions = optionalContribution<DocumentActions>(
  'workspace.documents',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/workspace.documents.ts',
    { eager: true, import: 'default' }
  )
);

export const NewDocumentButton = documentActions?.NewDocumentButton;
export const downloadFileEntry = documentActions?.downloadFileEntry;
