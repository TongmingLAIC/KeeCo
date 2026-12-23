import { DocumentNavigationGuard } from '@keeco/components/advanced/DocumentNavigationGuard';
import { useOfficePreview } from './OfficePreview';
import { OfficePreviewDock } from './OfficePreview';
import { useDocumentCollaborationSync } from './DocumentCollaborationSync';
import { useFileReadOnlyPresentation } from '@keeco/shared/hooks/useFileReadOnlyPresentation';
import type { DocumentPaneProps } from '@keeco/shared/pluginUI/sessionDocuments';

export function SessionDocumentPane({
  resize,
  editable,
  actionsContainer,
  canLeaveWorkspace,
  files
}: DocumentPaneProps) {
  const office = useOfficePreview();
  const sync = useDocumentCollaborationSync();
  const readOnly = useFileReadOnlyPresentation();
  return (
    <>
      <DocumentNavigationGuard
        active={Boolean(office.officeFile) || Boolean(canLeaveWorkspace)}
        canLeave={async () =>
          (await (canLeaveWorkspace?.() ?? true)) &&
          (await (office.canLeaveOfficeDocument?.() ?? true))
        }
        flush={
          !readOnly && (office.officeFile?.documentId || office.officeDocumentId)
            ? sync.saveNow
            : undefined
        }
      />
      <OfficePreviewDock
        files={files}
        resize={resize}
        agentEditing={!readOnly && editable && sync.ready}
        actionsContainer={actionsContainer}
      />
      {sync.notice}
    </>
  );
}
