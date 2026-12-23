import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { TextInput } from '@keeco/components/basic/TextFields';
import { Modal } from '@keeco/components/basic';
import { useEffect, useRef, useState } from 'react';
import type { ProjectView } from '@keeco/contracts';
import {
  announceProjectsChanged,
  deleteProject,
  getProjectDeletePreview,
  type ProjectDeletePreviewView
} from '@keeco/plugins/projects/client/projectApi';
import './projects.css';

const message = (error: unknown) =>
  error instanceof Error ? error.message : interfaceCopy('操作失败，请重试。');

/** Hard delete: typed-name confirmation lists exactly what the server will remove. */
export function ProjectDeleteDialog({
  project,
  onClose,
  onDeleted
}: {
  project: ProjectView;
  onClose: () => void;
  onDeleted: () => void;
}) {
  useInterfaceLanguage();
  const [preview, setPreview] = useState<ProjectDeletePreviewView>();
  const [previewError, setPreviewError] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  useEffect(() => {
    let active = true;
    setPreviewError('');
    void getProjectDeletePreview(project.id)
      .then((result) => {
        if (active) setPreview(result);
      })
      .catch((cause) => {
        if (active) setPreviewError(message(cause));
      });
    return () => {
      active = false;
    };
  }, [project.id]);
  async function confirm() {
    if (working.current || confirmText.trim() !== project.name) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const receipt = await deleteProject(project.id, project.revision);
      announceProjectsChanged();
      const directory = receipt.workspaceDirectory;
      if (directory && !directory.removed)
        window.dispatchEvent(
          new CustomEvent('keeco-session-project-moved', {
            detail: {
              text: interfaceCopy('项目已删除，但工作区目录未能从磁盘清除：{{v0}}', {
                v0: directory.path
              })
            }
          })
        );
      onDeleted();
      onClose();
    } catch (cause) {
      setError(message(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const matched = confirmText.trim() === project.name && project.name.length > 0;
  return (
    <Modal
      open
      title={interfaceCopy('删除项目')}
      onCancel={() => {
        if (!busy) onClose();
      }}
      onOk={() => void confirm()}
      okText={interfaceCopy('删除')}
      cancelText={interfaceCopy('取消')}
      confirmLoading={busy}
      okButtonProps={{ danger: true, disabled: !matched }}
      mask={{ closable: false }}
      keyboard={!busy}
      closable={!busy}
    >
      <p className="sess-muted">{project.name}</p>
      <StatusNotice as="p" tone="error" role="alert">
        {interfaceCopy(
          '删除将永久移除项目及其所有会话的消息与附件记录，无法恢复。此操作不可撤销。'
        )}
      </StatusNotice>
      <ul className="sess-project-delete-list">
        <li>
          {preview
            ? interfaceCopy('将删除 {{v0}} 个会话', { v0: preview.sessions })
            : interfaceCopy('读取会话…')}
        </li>
        {preview && preview.attachments > 0 ? (
          <li>{interfaceCopy('将清除 {{v0}} 条附件记录', { v0: preview.attachments })}</li>
        ) : null}
        {preview?.workspaceFolder ? (
          <li>
            {interfaceCopy('工作区目录将从磁盘删除：{{v0}}', { v0: preview.workspaceFolder })}
          </li>
        ) : null}
      </ul>
      <label className="sess-project-delete-confirm">
        {interfaceCopy('输入项目名称确认删除')}
        <TextInput
          autoFocus
          aria-label={interfaceCopy('输入项目名称确认删除')}
          placeholder={project.name}
          maxLength={120}
          value={confirmText}
          disabled={busy}
          onChange={(event) => setConfirmText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void confirm();
            }
          }}
        />
      </label>
      {previewError ? (
        <StatusNotice as="p" tone="warning" role="status">
          {previewError}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </Modal>
  );
}
