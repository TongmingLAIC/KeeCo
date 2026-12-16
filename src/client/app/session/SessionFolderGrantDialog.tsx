import { ChoiceCard, Modal, Radio, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { FolderOpen, LockKeyhole, PenLine } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { FolderAccessBadge } from './FolderAccessBadge';
import type { GrantedFolder } from './useSessionGrantedFolders';
import './SessionFolderGrant.css';

type Access = GrantedFolder['access'];

export function SessionFolderGrantDialog({
  path,
  currentAccess,
  scope = 'session',
  retryDisabled,
  onConfirm,
  onClose,
  onSelectAgain
}: {
  path: string;
  currentAccess?: Access;
  scope?: 'session' | 'project' | 'draft';
  retryDisabled?: boolean;
  onConfirm: (access: Access) => Promise<void>;
  onClose: () => void;
  onSelectAgain?: () => void;
}) {
  useInterfaceLanguage();
  const project = scope !== 'session';
  const [access, setAccess] = useState<Access>((project && currentAccess) || 'read');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submitted = useRef(false);
  const descriptionId = useId();
  const reselect = error ? onSelectAgain : undefined;
  const okText = reselect ? interfaceCopy('重新选择') : interfaceCopy('确认授权');
  async function confirm() {
    if (submitted.current) return;
    submitted.current = true;
    setBusy(true);
    try {
      await onConfirm(access);
      onClose();
    } catch (cause) {
      submitted.current = false;
      setBusy(false);
      setError(
        cause instanceof Error && cause.message
          ? cause.message
          : interfaceCopy('授权失败，请重新选择文件夹。')
      );
    }
  }
  return (
    <Modal
      open
      title={project ? interfaceCopy('文件夹权限') : interfaceCopy('授权文件夹')}
      overlaySize="compact"
      confirmLoading={busy}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) onClose();
      }}
      cancelButtonProps={{ disabled: busy }}
      cancelText={interfaceCopy('取消')}
      okButtonProps={{
        'aria-label': okText,
        disabled: busy || (!!reselect && retryDisabled) || (project && access === currentAccess)
      }}
      okText={okText}
      onOk={reselect ?? (() => void confirm())}
    >
      <div className="sess-folder-grant">
        <div className="sess-folder-grant-path">
          <FolderOpen size={18} aria-hidden />
          <strong>{path}</strong>
        </div>
        {currentAccess && (
          <div className="sess-folder-grant-current">
            {interfaceCopy('当前授权')}
            <FolderAccessBadge access={currentAccess} />
          </div>
        )}
        <p>
          {scope === 'draft'
            ? interfaceCopy('创建项目后，使用主文件夹的会话命令将获得此权限。')
            : project
              ? interfaceCopy('此权限仅适用于以项目主文件夹为工作目录的会话命令。')
              : interfaceCopy('仅本会话中的命令可使用此次授权。')}
        </p>
        <Radio.Group
          className="sess-folder-grant-options"
          aria-label={interfaceCopy('访问权限')}
          value={access}
          disabled={busy || !!reselect}
          onChange={(event) => {
            setError('');
            setAccess(event.target.value);
          }}
        >
          <ChoiceCard
            value="read"
            icon={<LockKeyhole size={16} />}
            label={interfaceCopy('只读')}
            aria-describedby={descriptionId + '-read'}
            description={
              <span id={descriptionId + '-read'}>
                {interfaceCopy('只允许读取，不影响其他授权的写入权限。')}
              </span>
            }
          />
          <ChoiceCard
            value="write"
            icon={<PenLine size={16} />}
            label={interfaceCopy('可读写')}
            aria-describedby={descriptionId + '-write'}
            description={
              <span id={descriptionId + '-write'}>
                {project
                  ? interfaceCopy('允许读取、新建、修改和删除此文件夹中的文件。')
                  : interfaceCopy('本会话中的命令可以读取、新建、修改和删除文件。')}
              </span>
            }
          />
        </Radio.Group>
        {error && (
          <StatusNotice as="div" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}
