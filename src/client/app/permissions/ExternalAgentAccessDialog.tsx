import { useEffect, useRef, useState } from 'react';
import { Button, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { ExternalAgentProvider } from '@keeco/contracts';
import { apiCommand } from '../../shared/api/client';
import { ApiError } from '../../shared/api/errors';
import './ExternalAgentAccessDialog.css';

type DirectoryGrant = {
  id: string;
  path: string;
  state: 'pending' | 'active' | 'revoked';
};

export function ExternalAgentAccessDialog({
  provider,
  name,
  project,
  onClose
}: {
  provider: ExternalAgentProvider;
  name: string;
  project: { projectId?: string; sessionId?: string };
  onClose: () => void;
}) {
  const base = `/api/v1/external-agents/${provider}/projects`;
  const [grant, setGrant] = useState<DirectoryGrant | null>(null);
  const [checking, setChecking] = useState(true);
  const [failure, setFailure] = useState('');
  const working = useRef(false);
  const initial = useRef<Promise<{ grant: DirectoryGrant | null }>>(undefined);
  function showError(error: unknown) {
    setFailure(error instanceof ApiError ? error.message : copy('暂时无法读取目录授权，请重试。'));
  }

  useEffect(() => {
    let active = true;
    initial.current ??= apiCommand(`${base}/choose`, project);
    void initial.current
      .then(({ grant }) => {
        if (active) setGrant(grant);
      })
      .catch((error) => {
        if (active) showError(error);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [base, project]);

  async function change(action: 'choose' | 'approve' | 'revoke') {
    if (working.current || checking || (action !== 'choose' && !grant)) return;
    working.current = true;
    setChecking(true);
    setFailure('');
    try {
      const result = await apiCommand<{ grant: DirectoryGrant | null }>(
        action === 'choose' ? `${base}/choose` : `${base}/${grant!.id}/${action}`,
        action === 'choose' ? project : {}
      );
      setGrant(result.grant);
    } catch (error) {
      showError(error);
    } finally {
      working.current = false;
      setChecking(false);
    }
  }

  return (
    <Modal
      title={copy('{{v0}} 的目录授权', { v0: name })}
      overlaySize="compact"
      centered
      open
      onCancel={() => {
        if (!checking) onClose();
      }}
      closable={!checking}
      mask={{ closable: !checking }}
      keyboard={!checking}
      footer={
        <>
          <Button type="text" disabled={checking} onClick={onClose}>
            {copy('关闭')}
          </Button>
          {(failure || grant?.state === 'revoked') && (
            <Button disabled={checking} onClick={() => void change('choose')}>
              {copy('重新检查')}
            </Button>
          )}
          {grant?.state === 'pending' && (
            <Button
              type="primary"
              loading={checking}
              disabled={!!failure}
              onClick={() => void change('approve')}
            >
              {copy('授权访问目录')}
            </Button>
          )}
          {grant?.state === 'active' && (
            <Button disabled={checking} onClick={() => void change('revoke')}>
              {copy('撤销目录授权')}
            </Button>
          )}
        </>
      }
    >
      {grant?.path && <p className="agent-consent-path">{grant.path}</p>}
      {grant && (
        <p>
          {copy(
            project.sessionId
              ? '此授权适用于这段会话。修改文件需审批。'
              : '此授权适用于该项目下使用此智能体的会话。修改文件需审批。'
          )}
        </p>
      )}
      {checking ? (
        <StatusNotice as="p" tone="loading" role="status">
          {copy('正在检查本地文件夹…')}
        </StatusNotice>
      ) : grant && grant.state !== 'pending' ? (
        <StatusNotice as="p" tone="info" role="status">
          {copy(grant.state === 'active' ? '目录已授权。' : '目录授权已撤销。')}
        </StatusNotice>
      ) : null}
      {failure && (
        <StatusNotice as="p" tone="error" role="alert">
          {failure}
        </StatusNotice>
      )}
    </Modal>
  );
}
