import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Modal, Select } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

const command = <T,>(action: string, body: unknown = {}) =>
  apiRequest<T>('/api/v1/connectors/devices/lan/' + action, { method: 'POST', body });
export type PeerContentGrantTarget = { pairingId: string; deviceId: string; label: string };
export function PeerContentGrant({
  target,
  onClose,
  onShared
}: {
  target: PeerContentGrantTarget;
  onClose(): void;
  onShared(): void;
}) {
  useInterfaceLanguage();
  const [projectId, setProjectId] = useState('');
  const [prefix, setPrefix] = useState('');
  const [ttl, setTtl] = useState(3600);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const projects = useQuery({
    queryKey: ['peer-file-projects'],
    queryFn: () => command<{ projects: { id: string; name: string }[] }>('files-projects'),
    retry: false
  });
  const listing = useQuery({
    queryKey: ['peer-grant-directories', projectId, prefix],
    queryFn: () =>
      command<{ truncated: boolean; entries: { name: string; kind: string }[] }>(
        'files-local-list',
        { projectId, prefix }
      ),
    enabled: !!projectId,
    retry: false
  });
  return (
    <Modal
      open
      title={interfaceCopy('内容授权')}
      overlaySize="standard"
      footer={null}
      onCancel={() => {
        if (!busy) onClose();
      }}
    >
      <div className="local-peer-form">
        <strong>{target.label}</strong>
        {error && <Alert type="error" title={error} />}
        <label>
          {interfaceCopy('项目')}
          <Select
            aria-label={interfaceCopy('项目')}
            placeholder={interfaceCopy('搜索项目')}
            showSearch={{ optionFilterProp: 'label' }}
            value={projectId || undefined}
            loading={projects.isFetching}
            disabled={busy || projects.isFetching}
            options={projects.data?.projects.map((p) => ({ value: p.id, label: p.name }))}
            onChange={(id) => {
              setProjectId(id);
              setPrefix('');
            }}
          />
        </label>
        {projects.isError && (
          <StatusNotice as="p" tone="error" role="alert">
            {interfaceCopy('项目读取失败')}
          </StatusNotice>
        )}
        {projects.data?.projects.length === 0 && (
          <StatusNotice as="p" tone="neutral" role="status">
            {interfaceCopy('暂无已绑定本地目录的项目')}
          </StatusNotice>
        )}
        {!!projectId && (
          <>
            <nav className="local-peer-actions" aria-label={interfaceCopy('授权目录')}>
              <span>{prefix || interfaceCopy('项目根目录')}</span>
              <Button
                variant="outlined"
                disabled={!prefix || busy}
                onClick={() => setPrefix(prefix.split('/').slice(0, -1).join('/'))}
              >
                {interfaceCopy('上一级')}
              </Button>
            </nav>
            {listing.isError && (
              <StatusNotice as="p" tone="error" role="alert">
                {interfaceCopy('目录读取失败')}
              </StatusNotice>
            )}
            {listing.data?.entries
              .filter((e) => e.kind === 'directory')
              .map((e) => (
                <Button
                  key={e.name}
                  variant="outlined"
                  disabled={busy}
                  onClick={() => setPrefix([prefix, e.name].filter(Boolean).join('/'))}
                >
                  {e.name}/
                </Button>
              ))}
            {listing.data?.truncated && (
              <StatusNotice as="p" tone="info" role="status">
                {interfaceCopy('仅显示前 2000 项')}
              </StatusNotice>
            )}
          </>
        )}
        <label>
          {interfaceCopy('授权时长')}
          <Select
            aria-label={interfaceCopy('授权时长')}
            value={ttl}
            disabled={busy}
            onChange={setTtl}
            options={[
              { value: 3600, label: interfaceCopy('1 小时') },
              { value: 86400, label: interfaceCopy('24 小时') }
            ]}
          />
        </label>
        <p>{interfaceCopy('此设备上的智能体可读取所选文件。撤销后，已接收的副本仍会保留。')}</p>
        <div className="keeco-decision-actions">
          <Button className="keeco-decision-cancel" onClick={onClose} disabled={busy}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="primary"
            loading={busy}
            disabled={!projectId || !listing.data || listing.isFetching || listing.isError}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                await command('grant', {
                  pairingId: target.pairingId,
                  resourceId: target.deviceId,
                  action: 'project.files.read',
                  scope: { projectId, pathPrefix: prefix },
                  purpose: projects.data?.projects.find((p) => p.id === projectId)?.name ?? '',
                  ttlSeconds: ttl
                });
                onShared();
                onClose();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : '授权未完成');
              } finally {
                setBusy(false);
              }
            }}
          >
            {interfaceCopy('确认授权')}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
