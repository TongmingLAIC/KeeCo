import type { FileReady } from '@keeco/shared/pluginUI/workspace';
import { useCallback, useMemo, useRef } from 'react';
import type { FileEntry } from './FileEntries';
import { fileEntryKey } from '@keeco/shared/pluginUI/fileNavigation';
import {
  useSessionDocuments,
  type SessionDocumentFile
} from '@keeco/shared/pluginUI/sessionDocuments';
import { filePreviewPresentation } from './FilePreviewContent';
import {
  documentTabKey,
  type useWorkspaceTabs,
  type WorkspaceTabOpenOptions
} from './useWorkspaceTabs';

export function useWorkspaceDocuments(
  {
    tabs,
    active,
    open,
    close,
    captureTarget,
    isTargetCurrent,
    replacePluginWithFile
  }: ReturnType<typeof useWorkspaceTabs>,
  revoked: boolean
) {
  const { open: openDocument, available } = useSessionDocuments();
  const activeKey = useRef(active);
  activeKey.current = active;
  function fileReadyFor(key: string): FileReady {
    const target = captureTarget(key);
    return async (file) => {
      if (revoked || !isTargetCurrent(target)) return false;
      if ('documentId' in file && activeKey.current === key && !(await openDocument(file)))
        return false;
      if (!isTargetCurrent(target)) return false;
      replacePluginWithFile(target, file);
      return true;
    };
  }
  const selected = tabs.find((tab) => tab.key === active);
  const files = useMemo(
    () => tabs.flatMap((tab) => (tab.kind === 'document' ? [tab.file] : [])),
    [tabs]
  );
  const pending = useRef<
    { file: SessionDocumentFile; options?: WorkspaceTabOpenOptions } | undefined
  >(undefined);
  const openDocumentTab = useCallback(
    (file: SessionDocumentFile) => {
      if (revoked) return;
      const request = pending.current;
      pending.current = undefined;
      const matches =
        request &&
        ((request.file.documentId && request.file.documentId === file.documentId) ||
          (request.file.attachmentId && request.file.attachmentId === file.attachmentId));
      open(
        { key: documentTabKey(file), kind: 'document', title: file.name, file },
        matches ? request.options : undefined
      );
    },
    [revoked, open]
  );
  const closeDocumentTab = useCallback(
    (file: SessionDocumentFile) => close(documentTabKey(file)),
    [close]
  );
  const openFileEntry = useCallback(
    async (entry: FileEntry, options?: WorkspaceTabOpenOptions) => {
      if (
        entry.kind === 'folder' ||
        revoked ||
        (options?.replaceTab && !isTargetCurrent(options.replaceTab))
      )
        return false;
      if (available && filePreviewPresentation(entry).opensDocument) {
        const file = {
          name: entry.name,
          documentId: entry.kind === 'document' ? entry.id : undefined,
          attachmentId: entry.kind === 'attachment' ? entry.id : undefined
        };
        const request = { file, options };
        pending.current = request;
        const opened = await openDocument(file);
        if (!opened && pending.current === request) pending.current = undefined;
        return opened;
      }
      open({ key: fileEntryKey(entry), kind: 'file', title: entry.name, entry }, options);
      return true;
    },
    [available, revoked, isTargetCurrent, openDocument, open]
  );
  return {
    activeDocument: selected?.kind === 'document' ? selected.file : undefined,
    files,
    openDocumentTab,
    closeDocumentTab,
    openFileEntry,
    fileReadyFor
  };
}
