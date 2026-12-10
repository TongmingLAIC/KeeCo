import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ProjectFileTree } from './ProjectFileTree';
import { useProjectReferences } from './useProjectReferences';
import { useState, type ReactNode } from 'react';
import { Modal, Button } from '@keeco/components/basic';
import { IconButton } from '@keeco/components/basic/Controls';
import { Link2 } from 'lucide-react';
import { ProjectReferences } from './ProjectReferenceManager';
import './ProjectReferences.css';

export function ProjectFilesNavigation({
  projectId,
  selectedPath,
  archived = false,
  workspaceMissing = false,
  previewContent,
  onReturn,
  presentation
}: {
  projectId: string;
  selectedPath?: string;
  archived?: boolean;
  workspaceMissing?: boolean;
  previewContent?: ReactNode;
  onReturn?: () => void;
  presentation?: 'tree' | 'directory';
}) {
  useInterfaceLanguage();
  const references = useProjectReferences(projectId);
  const [managing, setManaging] = useState(false);
  return (
    <>
      <ProjectFileTree
        presentation={presentation}
        projectId={projectId}
        selectedPath={selectedPath}
        archived={
          archived || (Boolean(references.references) && !references.error && !references.active)
        }
        workspaceMissing={workspaceMissing}
        previewContent={previewContent}
        onReturn={onReturn}
        references={references.references}
        toolbar={
          <IconButton
            label={interfaceCopy('管理项目参考')}
            icon={<Link2 size={15} />}
            onClick={() => setManaging(true)}
          />
        }
        notice={
          references.error ? (
            <StatusNotice as="p" tone="error" role="alert">
              {interfaceCopy('项目参考加载失败：')}
              {references.error} <Button onClick={references.retry}>{interfaceCopy('重试')}</Button>
            </StatusNotice>
          ) : !references.references ? (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('读取项目参考…')}
            </StatusNotice>
          ) : undefined
        }
      />
      <Modal
        title={interfaceCopy('管理项目参考')}
        open={managing}
        onCancel={() => setManaging(false)}
        footer={null}
      >
        <ProjectReferences
          key={projectId}
          projectId={projectId}
          active={!archived && references.active}
        />
      </Modal>
    </>
  );
}

export function ProjectFilesHome({ projectId }: { projectId: string }) {
  return <ProjectFilesNavigation projectId={projectId} presentation="directory" />;
}
