import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  ConnectServiceForm,
  type ServiceProvider,
  type ServiceCredentialTarget
} from '@keeco/shared/pluginUI/workspaceConnections';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { useAuth } from '@keeco/shared/auth';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Button,
  Checkbox,
  Drawer,
  Empty,
  Select,
  Space,
  Typography
} from '@keeco/components/basic';
import { Compass, X } from 'lucide-react';
import { apiGet } from '@keeco/shared/api';
import { isRepositoryProvider } from '@keeco/shared/repositoryProviders';
import { RepositoryAuthorization } from '@keeco/shared/pluginUI/repositoryViews';
import type { AgentSpec } from '@keeco/contracts/graph-definition';

interface Account {
  kind: 'service' | 'device';
  connectionId: string;
  connectorId: string;
  accountLabel: string;
  status: 'active' | 'expired' | 'revoked';
  grantedOperations: string[];
}
interface Connector {
  kind: 'service' | 'device';
  connectorId: string;
  title: string;
  operations: { id: string; title: string }[];
}

export function ConnectorConfigRow({
  spec,
  onChange,
  disabled
}: {
  spec: AgentSpec;
  onChange: (spec: AgentSpec) => void;
  disabled?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [connect, setConnect] = useState<{
    provider: ServiceProvider;
    target?: ServiceCredentialTarget;
  }>();
  const [busy, setBusy] = useState(false);
  const bindings = spec.connectorBindings ?? [];
  const accounts = useQuery({
    queryKey: ['agent-connector-accounts', user?.tenantId, user?.id],
    queryFn: () => apiGet<{ connections: Account[] }>('/api/v1/connections'),
    enabled: open || bindings.length > 0,
    staleTime: 0
  });
  const catalog = useQuery({
    queryKey: ['agent-connector-catalog', user?.tenantId, user?.id],
    queryFn: () => apiGet<{ connectors: Connector[] }>('/api/v1/connectors'),
    enabled: open
  });
  const update = (next: NonNullable<AgentSpec['connectorBindings']>) => {
    const updated = { ...spec };
    if (next.length) updated.connectorBindings = next;
    else delete updated.connectorBindings;
    onChange(updated);
  };
  const close = () => {
    if (!busy) {
      setOpen(false);
      setConnect(undefined);
    }
  };
  return (
    <div className="agent-plugin-row">
      <span className="agent-plugin-row-icon" aria-hidden>
        <Compass size={16} />
      </span>
      <div className="agent-plugin-row-copy">
        <strong>{interfaceCopy('插件账号')}</strong>
        {bindings.map((binding) => {
          const account = accounts.data?.connections.find(
            (item) => item.connectionId === binding.connectionId
          );
          return (
            <Space key={binding.connectorId} wrap>
              <span>
                {account?.accountLabel ?? binding.connectorId} · {binding.operations.join('、')}
              </span>
              {account && account.status !== 'active' ? (
                <Typography.Text type="danger">{interfaceCopy('授权已失效')}</Typography.Text>
              ) : null}
              <ConfirmActionButton
                type="text"
                disabled={disabled}
                aria-label={interfaceCopy('移除插件账号 {{v0}}', { v0: binding.connectorId })}
                icon={<X size={14} />}
                confirmTitle="从当前配置移除插件账号？"
                confirmContent="后续任务将不再使用此插件账号，外部账号授权仍保留。"
                onConfirm={() =>
                  update(bindings.filter((item) => item.connectorId !== binding.connectorId))
                }
              />
            </Space>
          );
        })}
        {accounts.error ? (
          <StatusNotice as="span" tone="warning">
            {interfaceCopy('账号授权暂时无法读取')}
          </StatusNotice>
        ) : null}
      </div>
      <Button type="text" disabled={disabled} onClick={() => setOpen(true)}>
        {interfaceCopy('选择插件账号')}
      </Button>
      <Drawer
        title={interfaceCopy('插件账号账号')}
        open={open}
        onClose={close}
        overlaySize="compact"
      >
        {connect ? (
          <>
            <Button type="text" disabled={busy} onClick={() => setConnect(undefined)}>
              {interfaceCopy('返回账号列表')}
            </Button>
            <ConnectServiceForm
              initialProvider={connect.provider}
              {...(isRepositoryProvider(connect.provider) && {
                fixedProvider: connect.provider,
                authorization: RepositoryAuthorization
              })}
              connection={connect.target}
              disabled={disabled}
              onBusyChange={setBusy}
              onConnected={async () => {
                await accounts.refetch();
                setConnect(undefined);
              }}
            />
          </>
        ) : (
          <>
            {accounts.isLoading || catalog.isLoading ? (
              <ContentState busy title={interfaceCopy('正在读取账号…')} />
            ) : null}
            {accounts.error || catalog.error ? (
              <StatusNotice as="p" tone="warning" role="alert">
                {interfaceCopy('无法读取插件账号，请稍后重试。')}
                <Button
                  type="text"
                  onClick={() => {
                    void accounts.refetch();
                    void catalog.refetch();
                  }}
                >
                  {interfaceCopy('重试')}
                </Button>
              </StatusNotice>
            ) : null}
            {!accounts.isLoading &&
            !accounts.error &&
            !accounts.data?.connections.some((item) => item.kind === 'service') ? (
              <Empty description={interfaceCopy('暂无已连接账号')} />
            ) : null}
            {(catalog.data?.connectors ?? [])
              .filter((connector) => connector.kind === 'service')
              .map((connector) => {
                const selected = bindings.find(
                  (item) => item.connectorId === connector.connectorId
                );
                const available = (accounts.data?.connections ?? []).filter(
                  (item) => item.kind === 'service' && item.connectorId === connector.connectorId
                );
                const account = available.find(
                  (item) => item.connectionId === selected?.connectionId
                );
                return (
                  <section key={connector.connectorId} style={{ marginBottom: 24 }}>
                    <h3>{connector.title}</h3>
                    {connector.kind === 'service' && (
                      <Button
                        type="text"
                        disabled={disabled}
                        onClick={() =>
                          setConnect({ provider: connector.connectorId as ServiceProvider })
                        }
                      >
                        {interfaceCopy('连接 {{v0}}', { v0: connector.title })}
                      </Button>
                    )}
                    {account && account.status !== 'revoked' && connector.kind === 'service' && (
                      <Button
                        type="text"
                        disabled={disabled}
                        onClick={() =>
                          setConnect({
                            provider: connector.connectorId as ServiceProvider,
                            target: {
                              connectionId: account.connectionId,
                              provider: connector.connectorId,
                              accountLabel: account.accountLabel
                            }
                          })
                        }
                      >
                        {interfaceCopy('重新授权')}
                      </Button>
                    )}
                    <Select
                      style={{ width: '100%' }}
                      aria-label={interfaceCopy('{{v0}} 账号', { v0: connector.title })}
                      placeholder={interfaceCopy('选择已授权账号')}
                      allowClear
                      disabled={disabled}
                      value={selected?.connectionId}
                      options={available.map((item) => ({
                        value: item.connectionId,
                        label: `${item.accountLabel}${item.status === 'active' ? '' : '（授权已失效）'}`,
                        disabled: item.status !== 'active'
                      }))}
                      onChange={(id: string | undefined) => {
                        const next = bindings.filter(
                          (item) => item.connectorId !== connector.connectorId
                        );
                        const chosen = available.find((item) => item.connectionId === id);
                        if (chosen)
                          next.push({
                            connectorId: connector.connectorId,
                            connectionId: chosen.connectionId,
                            operations: chosen.grantedOperations.filter((operation) =>
                              connector.operations.some((item) => item.id === operation)
                            )
                          });
                        update(next);
                      }}
                    />
                    {account && selected ? (
                      <Checkbox.Group
                        aria-label={interfaceCopy('{{v0}} 允许的操作', { v0: connector.title })}
                        value={selected.operations}
                        disabled={disabled || account.status !== 'active'}
                        options={connector.operations
                          .filter((op) => account.grantedOperations.includes(op.id))
                          .map((op) => ({ label: op.title, value: op.id }))}
                        onChange={(operations) => {
                          if (!operations.length)
                            update(bindings.filter((item) => item !== selected));
                          else
                            update(
                              bindings.map((item) =>
                                item === selected
                                  ? { ...item, operations: operations.map(String) }
                                  : item
                              )
                            );
                        }}
                      />
                    ) : null}
                  </section>
                );
              })}
          </>
        )}
      </Drawer>
    </div>
  );
}
