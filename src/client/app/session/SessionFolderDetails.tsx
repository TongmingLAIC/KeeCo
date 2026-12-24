import { Button, Modal, StatusNotice } from '@keeco/components/basic';
import type { ProjectAuxiliaryFolder } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { FolderAccessBadge } from '@keeco/components/advanced/FolderAccessBadge';
import { sessionProjects } from '../plugins/sessionProjects';
import type { GrantedFolder } from './useSessionGrantedFolders';

export function SessionFolderDetails({
  mainPath,
  auxiliaryFolders,
  grants,
  revoking,
  onRevoke,
  onClose
}: {
  mainPath: string | undefined;
  auxiliaryFolders: readonly ProjectAuxiliaryFolder[];
  grants: readonly GrantedFolder[];
  revoking: string | undefined;
  onRevoke: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  useInterfaceLanguage();
  const [error, setError] = useState('');
  async function revoke(id: string) {
    setError('');
    try {
      await onRevoke(id);
      if (!mainPath && grants.length === 1) onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试。'));
    }
  }
  return (
    <Modal open title={interfaceCopy('管理文件夹')} onCancel={onClose} footer={null}>
      <div className="sess-project-folder">
        {mainPath && (
          <section className="sess-project-create-folder">
            <div className="sess-project-field-label">{interfaceCopy('主文件夹')}</div>
            <div className="sess-project-folder-list">
              <div className="sess-project-folder-selection-value">
                {sessionProjects ? (
                  <sessionProjects.FolderLocation path={mainPath} primary />
                ) : (
                  mainPath
                )}
              </div>
            </div>
          </section>
        )}
        {auxiliaryFolders.length > 0 && (
          <section className="sess-project-create-folder">
            <div className="sess-project-field-label">{interfaceCopy('辅助文件夹')}</div>
            <div className="sess-project-folder-list">
              {auxiliaryFolders.map((folder) => (
                <div key={folder.id} className="sess-project-folder-selection-value">
                  {sessionProjects ? (
                    <sessionProjects.FolderLocation path={folder.path} />
                  ) : (
                    folder.path
                  )}
                  <FolderAccessBadge access={folder.access} />
                </div>
              ))}
            </div>
          </section>
        )}
        {grants.length > 0 && (
          <section className="sess-project-create-folder">
            <div className="sess-project-field-label">{interfaceCopy('已授权的文件夹')}</div>
            <div className="sess-project-folder-list">
              {grants.map((folder) => (
                <div key={folder.id} className="sess-project-folder-selection-value">
                  {sessionProjects ? (
                    <sessionProjects.FolderLocation path={folder.path} />
                  ) : (
                    folder.path
                  )}
                  <FolderAccessBadge access={folder.access} />
                  <Button
                    type="text"
                    size="small"
                    danger
                    aria-label={interfaceCopy('撤销对「{{v0}}」的授权', { v0: folder.path })}
                    disabled={!!revoking}
                    loading={revoking === folder.id}
                    onClick={() => void revoke(folder.id)}
                  >
                    {interfaceCopy('撤销授权')}
                  </Button>
                </div>
              ))}
            </div>
          </section>
        )}
        {error && (
          <StatusNotice tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}
