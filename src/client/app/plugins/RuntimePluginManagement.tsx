import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { refreshUIPlugins } from './uiPluginRefresh';
import { Button, Modal } from '@keeco/components/basic';
import { AssetIdentifier } from '@keeco/components/basic/AssetIdentifier';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { runtimePluginsApi, type RuntimePluginView } from '@keeco/shared/api/runtimePlugins';
import { useAuth } from '@keeco/shared/auth';
import { ManagementCredentialBoundary } from '@keeco/components/advanced/auth/ManagementCredentialBoundary';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import './RuntimePluginManagement.css';

export function RuntimePluginManagement() {
  useInterfaceLanguage();
  const [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, setParams] = useSearchParams();
  return (
    <Modal
      open
      title={interfaceCopy('插件管理')}
      overlaySize="wide"
      footer={null}
      closable={!busy}
      mask={{ closable: !busy }}
      onCancel={() =>
        setParams(
          (previous) => {
            const next = new URLSearchParams(previous);
            next.delete('manage');
            next.delete('plugin');
            return next;
          },
          { replace: true }
        )
      }
    >
      {authorized ? (
        <ManagementCredentialBoundary scope="platform">
          <ManagementContent authorized busy={busy} setBusy={setBusy} />
        </ManagementCredentialBoundary>
      ) : (
        <ManagementContent busy={busy} setBusy={setBusy} onAuthorize={() => setAuthorized(true)} />
      )}
    </Modal>
  );
}
function ManagementContent({
  authorized = false,
  onAuthorize,
  busy,
  setBusy
}: {
  authorized?: boolean;
  onAuthorize?: () => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const client = useQueryClient();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<RuntimePluginView>();
  const query = useQuery({
    queryKey: ['runtime-plugin-management', authSubjectId(user), authorized],
    queryFn: ({ signal }) => runtimePluginsApi.list(signal),
    retry: false,
    refetchInterval: 2000
  });
  const selected = query.data?.entries.find((row) => row.key === params.get('plugin'));
  const navigate = (key?: string, close = false) =>
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (key) next.set('plugin', key);
        else next.delete('plugin');
        if (close) next.delete('manage');
        return next;
      },
      { replace: true }
    );
  const change = async (row: RuntimePluginView, enabled: boolean) => {
    setBusy(true);
    setError('');
    try {
      await runtimePluginsApi.change({
        key: row.key,
        enabled,
        expectedRevision: row.revision,
        idempotencyKey: createClientIdempotencyKey('runtime-plugin-control')
      });
      setConfirm(undefined);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['runtime-plugin-management'] }),
        refreshUIPlugins(client),
        client.invalidateQueries({ queryKey: ['published-plugin-resources'] })
      ]);
    } catch {
      setError('操作未确认，请刷新状态后重试。');
    } finally {
      setBusy(false);
    }
  };
  const status = {
    enabled: '已启用',
    disabled: '已停用',
    changing: '正在应用',
    failed: '操作未完成',
    unavailable: '服务不可用'
  };
  return (
    <div className="runtime-plugin-management">
      {query.isPending ? (
        <StatusNotice as="p" tone="loading" role="status">
          {interfaceCopy('正在读取插件状态')}
        </StatusNotice>
      ) : null}
      {query.isError ? (
        <LoadFailure title={interfaceCopy('插件状态读取失败')} onRetry={query.refetch} />
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy(error)}{' '}
          <Button type="text" disabled={busy} onClick={() => void query.refetch()}>
            {interfaceCopy('刷新状态')}
          </Button>
        </StatusNotice>
      ) : null}
      {query.data ? (
        <>
          <p>
            {interfaceCopy('操作范围')}：{interfaceCopy(query.data.scope)}
          </p>
          {!query.data.canManage ? (
            <StatusNotice as="p" tone="warning" role="status">
              {interfaceCopy('当前账号没有此宿主的插件管理权限。')}
              {onAuthorize && query.data.scope !== '当前本机' ? (
                <Button type="text" onClick={onAuthorize}>
                  {interfaceCopy('管理授权')}
                </Button>
              ) : null}
            </StatusNotice>
          ) : null}
          {selected ? (
            <>
              <Button type="text" disabled={busy} onClick={() => navigate()}>
                {interfaceCopy('返回插件列表')}
              </Button>
              <h2>{interfaceCopy(selected.name)}</h2>
              <AssetIdentifier value={selected.key} />
              <p>
                {interfaceCopy('版本')} {selected.version} ·{' '}
                <StatusNotice as="span" tone="info" role="status">
                  {interfaceCopy(status[selected.status])}
                </StatusNotice>
              </p>
              <p>{interfaceCopy(selected.consequence)}</p>
              <div className="runtime-plugin-actions">
                {confirm?.key === selected.key ? (
                  <>
                    <StatusNotice as="p" tone="warning" role="alert">
                      {interfaceCopy('确认停用此插件？')}{' '}
                      {interfaceCopy('相关页面会关闭，未提交的编辑不会保存。')}
                    </StatusNotice>
                    <Button
                      type="text"
                      disabled={busy || query.isError || !query.data.canManage}
                      onClick={() => void change(confirm, false)}
                    >
                      {interfaceCopy(busy ? '正在应用' : '确认停用')}
                    </Button>
                    <Button type="text" disabled={busy} onClick={() => setConfirm(undefined)}>
                      {interfaceCopy('取消')}
                    </Button>
                  </>
                ) : (
                  <Button
                    type="text"
                    disabled={
                      busy ||
                      query.isError ||
                      !query.data.canManage ||
                      !selected.available ||
                      selected.status === 'changing'
                    }
                    onClick={() =>
                      selected.status === 'failed' || selected.status === 'unavailable'
                        ? void change(selected, selected.enabled)
                        : selected.active
                          ? setConfirm(selected)
                          : void change(selected, true)
                    }
                  >
                    {interfaceCopy(
                      busy
                        ? '正在应用'
                        : selected.status === 'failed' || selected.status === 'unavailable'
                          ? '重试'
                          : selected.active
                            ? '停用'
                            : '启用'
                    )}
                  </Button>
                )}
                {selected.status === 'enabled' && !busy ? (
                  <Link to={selected.href}>{interfaceCopy('打开')}</Link>
                ) : null}
              </div>
            </>
          ) : (
            <div className="runtime-plugin-list">
              {query.data.entries.map((row) => (
                <Button
                  key={row.key}
                  htmlType="button"
                  onClick={() => {
                    setConfirm(undefined);
                    setError('');
                    navigate(row.key);
                  }}
                >
                  <span>
                    <strong>{interfaceCopy(row.name)}</strong>
                    <AssetIdentifier value={row.key} />
                  </span>
                  <span>
                    {interfaceCopy(status[row.status])} · {row.version}
                  </span>
                </Button>
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
