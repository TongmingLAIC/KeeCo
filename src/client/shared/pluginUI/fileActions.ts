import type { ComponentType, ReactNode } from 'react';
import type { FileEntry, DesktopFileControls } from '../api/types/files';
import type { MenuProps } from '@keeco/components/basic';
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
type NativeActions = (directory?: DesktopFileControls | null) => {
  enabled: boolean;
  menu(entry?: FileEntry): MenuProps['items'];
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
