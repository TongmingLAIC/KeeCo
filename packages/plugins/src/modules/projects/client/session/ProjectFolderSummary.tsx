import { Button, Modal } from '@keeco/components/basic';
import type { ProjectAuxiliaryFolder, ProjectView } from '@keeco/contracts';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Folders } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FolderAccessBadge } from '@keeco/components/advanced/FolderAccessBadge';
import { ProjectFolderLocation } from './ProjectAuxiliaryFolders';

export function ProjectFolderSummary({
  project,
  compact
}: {
  project: ProjectView;
  compact?: boolean;
}) {
  if (!project.auxiliaryFolders?.length || !project.localFolder || project.lifecycle !== 'active')
    return null;
  return (
    <FolderDetails
      projectId={project.id}
      mainPath={project.localFolder.path}
      folders={project.auxiliaryFolders}
      compact={!!compact}
    />
  );
}

function FolderDetails({
  projectId,
  mainPath,
  folders,
  compact
}: {
  projectId: string;
  mainPath: string;
  folders: ProjectAuxiliaryFolder[];
  compact: boolean;
}) {
  useInterfaceLanguage();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const label = interfaceCopy('辅助文件夹（{{v0}}）', { v0: String(folders.length) });
  return (
    <>
      <Button
        type="text"
        size="small"
        htmlType="button"
        icon={<Folders size={15} aria-hidden />}
        aria-haspopup="dialog"
        aria-label={label}
        title={label}
        onClick={() => setOpen(true)}
      >
        {compact ? folders.length : label}
      </Button>
      <Modal
        title={interfaceCopy('项目文件夹')}
        open={open}
        onCancel={() => setOpen(false)}
        cancelText={interfaceCopy('关闭')}
        okText={interfaceCopy('管理文件夹')}
        onOk={() => {
          setOpen(false);
          navigate(projectManagementHref(projectId) + '&tab=settings');
        }}
      >
        <div className="sess-project-folder">
          <section className="sess-project-create-folder">
            <div className="sess-project-field-label">
              {interfaceCopy('主文件夹')} <FolderAccessBadge access="write" />
            </div>
            <div className="sess-project-folder-panel">
              <div className="sess-project-folder-selection-value">
                <ProjectFolderLocation path={mainPath} primary />
              </div>
            </div>
          </section>
          <section className="sess-project-create-folder">
            <div className="sess-project-field-label">{interfaceCopy('辅助文件夹')}</div>
            <div className="sess-project-folder-panel">
              <div className="sess-project-folder-list">
                {folders.map((folder) => (
                  <div key={folder.id} className="sess-project-folder-selection-value">
                    <ProjectFolderLocation path={folder.path} />
                    <FolderAccessBadge access={folder.access} />
                  </div>
                ))}
              </div>
              <p className="sess-project-folder-hint">
                {interfaceCopy('此权限仅适用于以项目主文件夹为工作目录的会话命令。')}
              </p>
            </div>
          </section>
        </div>
      </Modal>
    </>
  );
}
