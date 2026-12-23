import { useEffect, useRef } from 'react';
import type {
  SessionInteraction,
  SessionRootProps,
  SessionWorkspaceProps
} from '@keeco/shared/pluginUI/sessionInteractions';
import { OfficePreviewProvider, useOfficePreview } from './OfficePreview';
import { SessionPptToolbarScope } from './officeViewState';
import { OpenOfficeFromNavigation } from './openOfficeFromNavigation';
import { OfficeWritingFeedbackProvider } from './OfficeWritingFeedback';
import { OfficeComposerIntegrationProvider } from './OfficeComposerIntegration';
import { DocumentCollaborationSync } from './DocumentCollaborationSync';
import { SessionDocumentPane } from './SessionDocumentPane';

function Root({ accountScope, surface, children }: SessionRootProps) {
  return (
    <OfficePreviewProvider pane={SessionDocumentPane}>
      <SessionPptToolbarScope.Provider value={accountScope}>
        <OpenOfficeFromNavigation resumePending={surface === 'session'} />
        <OfficeComposerIntegrationProvider>{children}</OfficeComposerIntegrationProvider>
      </SessionPptToolbarScope.Provider>
    </OfficePreviewProvider>
  );
}

function Workspace({
  scope,
  activeTab,
  activeDocument,
  files,
  revoked,
  openDocumentTab,
  closeDocumentTab,
  canQuote,
  runId,
  onQuote,
  children
}: SessionWorkspaceProps) {
  const {
    setOfficeCollaborationId,
    officeCollaborationKey,
    officeWorkspaceInstance,
    openOfficePreview,
    cancelPendingOfficeOpen,
    officeFile,
    officeDocumentId,
    officeOpenRevision,
    officePreviewOpen
  } = useOfficePreview();
  useEffect(() => {
    setOfficeCollaborationId(scope, { restorePreview: false });
  }, [setOfficeCollaborationId, scope]);

  const restored = useRef<{ scope: string; instance?: object } | undefined>(undefined);
  useEffect(() => {
    if (
      officeCollaborationKey !== scope ||
      (restored.current?.scope === scope && restored.current.instance === officeWorkspaceInstance)
    )
      return;
    restored.current = { scope, instance: officeWorkspaceInstance };
    if (!revoked && activeDocument) void openOfficePreview(activeDocument);
  }, [
    scope,
    officeCollaborationKey,
    officeWorkspaceInstance,
    openOfficePreview,
    activeDocument,
    revoked
  ]);

  useEffect(() => {
    if (!activeDocument || revoked) cancelPendingOfficeOpen();
  }, [activeTab, activeDocument, revoked, cancelPendingOfficeOpen]);

  const activation = JSON.stringify([
    scope,
    officeFile?.documentId || officeFile?.attachmentId,
    officeOpenRevision,
    officePreviewOpen,
    revoked
  ]);
  const consumed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (officeCollaborationKey !== scope || consumed.current === activation) return;
    // An inherited preview must not displace the restored active tab.
    const inherited =
      consumed.current === undefined &&
      officeFile &&
      files.some((file) =>
        officeFile.documentId
          ? file.documentId === officeFile.documentId
          : !file.documentId && file.attachmentId === officeFile.attachmentId
      );
    consumed.current = activation;
    if (!officeFile || inherited) return;
    if (officePreviewOpen && !revoked) openDocumentTab(officeFile);
    else closeDocumentTab(officeFile);
  }, [
    scope,
    officeCollaborationKey,
    activation,
    officeFile,
    files,
    officePreviewOpen,
    revoked,
    openDocumentTab,
    closeDocumentTab
  ]);

  return (
    <OfficeWritingFeedbackProvider
      scope={canQuote ? scope : undefined}
      runId={runId}
      onQuote={onQuote}
    >
      <DocumentCollaborationSync
        documentId={revoked ? undefined : officeFile?.documentId || officeDocumentId}
      >
        {children}
      </DocumentCollaborationSync>
    </OfficeWritingFeedbackProvider>
  );
}

export const officeSessionInteraction: SessionInteraction = { id: 'keeco.office', Root, Workspace };
