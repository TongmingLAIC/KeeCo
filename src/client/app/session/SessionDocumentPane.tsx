import { DocumentNavigationGuard } from '@keeco/plugins/documents/client/DocumentNavigationGuard';
import { useOfficePreview } from '@keeco/plugins/documents/client/OfficePreview';
import { OfficePreviewDock } from '@keeco/plugins/documents/client/OfficePreview';
import { useDocumentCollaborationSync } from './DocumentCollaborationSync';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';
import type { OfficePreviewResize } from '@keeco/plugins/documents/client/OfficePreview';

export function SessionDocumentPane({
  resize,
  editable,
  actionsContainer,
  canLeaveWorkspace,
  files
}: {
  resize?: OfficePreviewResize;
  editable: boolean;
  actionsContainer?: HTMLElement | null;
  canLeaveWorkspace?: () => boolean | Promise<boolean>;
  files?: import('@keeco/plugins/documents/client/OfficePreview').PreviewFile[];
}) {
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
