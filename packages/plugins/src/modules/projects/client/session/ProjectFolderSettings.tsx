import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Plus } from 'lucide-react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { ProjectAuxiliaryFolders, ProjectFolderLocation } from './ProjectAuxiliaryFolders';
import type { ProjectView } from '@keeco/contracts';
import { Button, Modal } from '@keeco/components/basic';
import { ContentState } from '@keeco/components/basic/ContentState';

import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { projectMessage, useProjectsCatalog } from './ProjectControls';
import { FolderAccessBadge } from '@keeco/components/advanced/FolderAccessBadge';
import {
  announceProjectsChanged,
  chooseProjectFolder,
  updateProjectFolder,
  updateProjectAuxiliaryFolders,
  type LocalFolderSelection
} from '@keeco/plugins/projects/client/projectApi';

export function ProjectFolderSettings({
  project,
  onChanged,
  onBrowse,
  compact = false
}: {
  project: ProjectView;
  onChanged: (project: ProjectView) => void;
  onBrowse: () => void;
  compact?: boolean;
}) {
  useInterfaceLanguage();
  const catalog = useProjectsCatalog();
  const [selection, setSelection] = useState<LocalFolderSelection>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const unlinkDetails = (
    <>
      <p className="sess-project-folder-path">{project.localFolder?.path}</p>
      {interfaceCopy('后续会话和文件操作将不再使用此目录，原文件夹及其中的文件会保留。')}
      {!!project.auxiliaryFolders?.length && (
        <p>{interfaceCopy('同时移除本项目所有辅助文件夹的授权，保留本地文件。')}</p>
      )}
    </>
  );
  const canChange = catalog.localFoldersAvailable && project.lifecycle === 'active';
  async function choose() {
    setBusy(true);
    setError('');
    try {
      const result = await chooseProjectFolder();
      if (result.selection) setSelection(result.selection);
    } catch (cause) {
      setError(projectMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  function changed(next: ProjectView) {
    onChanged(next);
    announceProjectsChanged();
    window.dispatchEvent(new CustomEvent('keeco-project-folder-changed', { detail: project.id }));
  }
  async function save(token: string | null) {
    setBusy(true);
    setError('');
    try {
      const result = await updateProjectFolder(project, token);
      changed(result.project);
      setSelection(undefined);
      window.dispatchEvent(new CustomEvent('keeco-project-files-changed', { detail: project.id }));
    } catch (cause) {
      setError(projectMessage(cause));
      throw cause;
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {!project.localFolder && !canChange ? (
        <ContentState
          layout="fill"
          title={interfaceCopy('未关联文件夹')}
          description={interfaceCopy(
            '在桌面客户端中关联本机文件夹，即可在项目中浏览和使用其中的文件。'
          )}
          actions={
            <Button variant="outlined" onClick={onBrowse}>
              {interfaceCopy('浏览项目文件')}
            </Button>
          }
        />
      ) : (
        <section className="sess-project-folder" aria-label={interfaceCopy('项目文件夹')}>
          <div className="sess-project-create-folder">
            <div className="sess-project-field-label">
              {interfaceCopy('主文件夹')}
              {canChange && <FolderAccessBadge access="write" />}
            </div>
            <div className="sess-project-folder-panel">
              {project.localFolder ? (
                <div className="sess-project-folder-selection-value">
                  <ProjectFolderLocation primary path={project.localFolder.path} />
                  <div className="sess-project-folder-actions">
                    <Button
                      size="small"
                      variant="text"
                      onClick={onBrowse}
                      data-project-entry="files"
                    >
                      {interfaceCopy('浏览文件')}
                    </Button>
                    {canChange && (
                      <>
                        <Button
                          size="small"
                          color="primary"
                          variant="text"
                          disabled={busy}
                          onClick={() => void choose()}
                        >
                          {interfaceCopy('更换文件夹')}
                        </Button>
                        <ConfirmActionButton
                          size="small"
                          variant="text"
                          disabled={busy}
                          confirmTitle={interfaceCopy('取消关联文件夹？')}
                          confirmContent={unlinkDetails}
                          onConfirm={() => save(null)}
                        >
                          {interfaceCopy('取消关联')}
                        </ConfirmActionButton>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <Button
                    className="sess-project-folder-add"
                    block
                    icon={<Plus size={16} aria-hidden />}
                    variant="dashed"
                    disabled={busy}
                    onClick={() => void choose()}
                  >
                    {interfaceCopy('关联文件夹')}
                  </Button>
                  <p className="sess-project-folder-hint">
                    {interfaceCopy('关联后，项目可在此文件夹中读取、新建、修改和删除文件。')}
                  </p>
                  {compact && (
                    <Button variant="text" onClick={onBrowse} data-project-entry="files">
                      {interfaceCopy('浏览文件')}
                    </Button>
                  )}
                </>
              )}
              {error && !selection && (
                <StatusNotice as="p" tone="error" role="alert">
                  {error}
                </StatusNotice>
              )}
            </div>
          </div>
          {canChange && project.localFolder && (
            <ProjectAuxiliaryFolders
              key={project.id}
              mainPath={project.localFolder.path}
              folders={project.auxiliaryFolders ?? []}
              disabled={busy}
              onChoosing={setBusy}
              onChange={async (folders) => {
                setError('');
                const result = await updateProjectAuxiliaryFolders(
                  project,
                  folders.map((folder) =>
                    'id' in folder
                      ? { id: folder.id, access: folder.access }
                      : { selectionToken: folder.selectionToken, access: folder.access }
                  )
                );
                changed(result.project);
              }}
            />
          )}
        </section>
      )}
      <Modal
        title={project.localFolder ? interfaceCopy('更换关联文件夹') : interfaceCopy('关联文件夹')}
        overlaySize="compact"
        open={!!selection}
        onCancel={() => {
          if (!busy) setSelection(undefined);
        }}
        onOk={() => {
          if (selection && !busy) void save(selection.token).catch(() => {});
        }}
        okText={interfaceCopy('保存')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
      >
        <dl className="sess-project-folder-selection">
          {project.localFolder && (
            <>
              <dt>{interfaceCopy('已关联文件夹')}</dt>
              <dd>{project.localFolder.path}</dd>
            </>
          )}
          <dt>{interfaceCopy('所选目录')}</dt>
          <dd>
            <strong>{selection?.path}</strong>
            <Button type="text" disabled={busy} onClick={() => void choose()}>
              {interfaceCopy('重新选择')}
            </Button>
          </dd>
          <dt>{interfaceCopy('访问权限')}</dt>
          <dd>
            <FolderAccessBadge access="write" />
          </dd>
        </dl>
        <StatusNotice tone="info">
          {interfaceCopy(
            '保存后，本项目可在所选文件夹中读取、新建、修改和删除文件。更换文件夹不会迁移或删除原有文件。'
          )}
        </StatusNotice>
        {error ? (
          <StatusNotice as="p" tone="error" role="alert">
            {error}
          </StatusNotice>
        ) : null}
      </Modal>
    </>
  );
}
