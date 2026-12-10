import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ConversationContentButton } from '@keeco/components/advanced/ConversationContent';
import { useEffect, useMemo, type ReactNode } from 'react';
import { useOfficePreview } from '@keeco/plugins/documents/client/OfficePreview';
import ArtifactPane from './ArtifactPane';
import type { SessionItemView } from './types';

export function SessionChangesCard({
  artifacts,
  children,
  hidden = false,
  onOpen,
  onClose,
  onOpenWorkingFile
}: {
  artifacts: SessionItemView[];
  children?: ReactNode;
  hidden?: boolean;
  onOpen: (resourceId: string, versionRef: string, mode?: 'snapshot') => void;
  onClose: () => void;
  onOpenWorkingFile: () => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const office = useOfficePreview();
  const files = useMemo(
    () =>
      artifacts.filter((item) => {
        const payload = item.payload as { resourceId?: string } | null;
        return Boolean(payload?.resourceId);
      }),
    [artifacts]
  );
  useEffect(() => {
    if (hidden) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [hidden, onClose]);
  return (
    <section
      id="session-file-changes"
      className="sess-changes-panel"
      hidden={hidden}
      data-authoring={Boolean(children) || undefined}
      aria-label={interfaceCopy('产物与变更')}
    >
      {children}
      {office.officeFile ? (
        <div className="sess-changes-working-file">
          <p>{interfaceCopy('当前文档')}</p>
          <ConversationContentButton
            kind="working-file"
            onClick={() => {
              office.openOfficePreview(office.officeFile!);
              onOpenWorkingFile();
              onClose();
            }}
          >
            <FileTypeIcon name={office.officeFile.name} size={24} />
            <span>{office.officeFile.name}</span>
          </ConversationContentButton>
        </div>
      ) : null}
      {files.length ? (
        <div className="sess-changes-files">
          <ArtifactPane
            browseOnly
            artifacts={files}
            listLabel={interfaceCopy('会话产物')}
            onOpen={onOpen}
          />
        </div>
      ) : !office.officeFile && !children ? (
        <p className="sess-muted">{interfaceCopy('还没有产物或变更')}</p>
      ) : null}
    </section>
  );
}
