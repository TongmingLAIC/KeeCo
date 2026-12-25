import { createContext, useCallback, useContext, type ComponentType } from 'react';

export interface SessionDocumentFile {
  documentId?: string;
  attachmentId?: string;
  name: string;
}

export interface DocumentPaneResize {
  edge?: 'left' | 'right';
  width: number;
  min: number;
  max: number;
  onResize: (width: number) => void;
  onReset: () => void;
}

export interface DocumentPaneProps {
  resize?: DocumentPaneResize;
  editable: boolean;
  actionsContainer?: HTMLElement | null;
  canLeaveWorkspace?: () => boolean | Promise<boolean>;
  files?: SessionDocumentFile[];
}

export interface SessionDocuments {
  available: boolean;
  file?: SessionDocumentFile;
  visible?: boolean;
  error?: string;
  open(file: SessionDocumentFile): Promise<boolean>;
  cancelPending?(): void;
  canClose?(file: SessionDocumentFile): boolean | Promise<boolean>;
  close?(): void;
  Pane?: ComponentType<DocumentPaneProps>;
}

export const SessionDocumentsContext = createContext<SessionDocuments>({
  available: false,
  open: async () => false
});
export const useSessionDocuments = () => useContext(SessionDocumentsContext);
export const DocumentViewActive = createContext(true);
export const DocumentViewRestoreFocus = createContext(true);

export const DocumentReferenceContext = createContext<Readonly<Record<string, string>>>({});

export function useOpenSessionDocument(
  override?: (file: SessionDocumentFile) => boolean | Promise<boolean>
) {
  const documents = useSessionDocuments();
  const open = override ?? documents.open;
  const references = useContext(DocumentReferenceContext);
  return useCallback(
    (file: SessionDocumentFile) => {
      if (file.documentId || !file.attachmentId || !Object.hasOwn(references, file.attachmentId))
        return open(file);
      const documentId = references[file.attachmentId];
      return open(documentId ? { ...file, documentId } : file);
    },
    [open, references]
  );
}
