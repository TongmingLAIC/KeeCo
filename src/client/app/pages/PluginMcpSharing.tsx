import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { ConfirmationDetails } from './ConfirmationDetails';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import './McpRegistry.css';
import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import { Cable, ListChecks, Plus, QrCode, UserRound } from 'lucide-react';
import { McpConnectionField, McpGrantReceipt } from './McpGrantReceipt';
import { mcpFrameworkNames, mcpFrameworkForClient } from '@keeco/contracts';
import { McpFrameworkPicker } from './McpFrameworkPicker';
import { installMcpClient, McpClientInstall } from './McpClientInstall';
import { useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Checkbox, ContentState, QRCode, Tag } from '@keeco/components/basic';
import { DisconnectAccountButton } from '@keeco/components/basic/ConnectionDialogTitle';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

type ScopeGrant = { kind: string; id: string; read: boolean; write: boolean };
type ScopePolicy = {
  packageKey: string;
  title: string;
  description: string;
  scopeLabel: string;
  kindLabel(kind: string): string;
  tools(rights: ScopeGrant[]): string[];
  selectionLabel(rights: ScopeGrant[]): string;
};
const scopePolicies = uniqueEntries(
  'catalog.mcpScopes',
  discoverContributions<ScopePolicy>(
    'catalog.mcpScopes',
    import.meta.glob(
      '../../../../packages/plugins/src/modules/**/client/contributions/catalog.mcpScopes.ts',
      { eager: true, import: 'default' }
    )
  ).map((policy) => [policy.packageKey, policy] as const)
);
type Access = {
  installedAt?: string;
  lastHandshake?: string | null;
  scopes?: ScopeGrant[];
  id: string;
  client: string;
  active: boolean;
  tools: string[];
  url: string | null;
};
type Created = { id: string; url: string; token: string };
export function PluginMcpSharing({
  installationId,
  packageKey,
  serviceName = packageKey,
  ownerKey,
  drawer = false,
  onIssuing,
  onComplete,
  readOnly = false
}: {
  installationId: string;
  packageKey: string;
  serviceName?: string;
  readOnly?: boolean;
  drawer?: boolean;
  onIssuing?(busy: boolean): void;
  onComplete?(): void;
  ownerKey?: string;
}) {
  const clientInput = useId();
  const [copyFailed, setCopyFailed] = useState(false);
  const [name, setName] = useState('Codex');
  const [selected, setSelected] = useState<string[]>([]);
  const [created, setCreated] = useState<
    | (Created & {
        client: string;
        permissions: string[];
        installed?: boolean;
        installError?: string;
      })
    | null
  >(null);
  const [adding, setAdding] = useState(false);
  const [rights, setRights] = useState<ScopeGrant[]>([]);
  const client = useQueryClient();
  const key = ['plugin-mcp-sharing', installationId, packageKey, ownerKey];
  const path = '/api/v1/plugin-mcp/installations/' + encodeURIComponent(installationId);
  const access = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      apiGet<{
        tools: { name: string; title: string }[];
        scopes?: { kind: string; id: string; label: string; writable: boolean }[];
        clients: Access[];
        listenerError: string;
      }>(path, { signal, query: { key: packageKey } }),
    retry: false
  });
  const policy = scopePolicies.get(packageKey);
  const missingPolicy = access.data?.scopes !== undefined && !policy;
  const tools = policy ? policy.tools(rights) : selected;
  const changeRight = (kind: string, id: string, right: 'read' | 'write', checked: boolean) =>
    setRights((previous) => {
      const before = previous.find((s) => s.id === id && s.kind === kind) ?? {
        kind,
        id,
        read: false,
        write: false
      };
      return [...previous.filter((s) => s !== before), { ...before, [right]: checked }].filter(
        (s) => s.read || s.write
      );
    });
  const create = useMutation({
    gcTime: 0,
    mutationFn: async (install: boolean) => {
      if (missingPolicy) throw new Error(copy('当前入口不可用。'));
      const grant = await apiCommand<Created>(path, {
        client: name.trim(),
        key: packageKey,
        tools,
        ...(policy ? { scopes: rights } : {})
      });
      if (!install) return grant;
      try {
        await installMcpClient(grant.id);
        return { ...grant, installed: true };
      } catch (error) {
        return {
          ...grant,
          installError: error instanceof Error ? error.message : copy('添加失败，请重试。')
        };
      }
    },
    onMutate: () => onIssuing?.(true),
    onSettled: () => onIssuing?.(false),
    onSuccess: async (result) => {
      const permissions = policy
        ? rights.map((grant) => {
            const scope = access.data?.scopes?.find(
              (row) => row.id === grant.id && row.kind === grant.kind
            );
            return [
              scope?.label ?? grant.id,
              grant.read && copy('读取'),
              grant.write && copy('写入')
            ]
              .filter(Boolean)
              .join(' · ');
          })
        : tools.map((tool) =>
            copy(access.data?.tools.find((row) => row.name === tool)?.title ?? tool)
          );
      setCreated({ ...result, client: name.trim(), permissions });
      setAdding(false);
      setCopyFailed(false);
      setSelected([]);
      setRights([]);
      await client.invalidateQueries({
        queryKey: ['plugin-mcp-sharing', installationId, packageKey]
      });
    }
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      apiCommand('/api/v1/plugin-mcp/clients/' + encodeURIComponent(id) + '/revoke', {}),
    onMutate: () => onIssuing?.(true),
    onSettled: () => onIssuing?.(false),
    onSuccess: async (_, id) => {
      if (created?.id === id) setCreated(null);
      await client.invalidateQueries({
        queryKey: ['plugin-mcp-sharing', installationId, packageKey]
      });
    }
  });
  if (access.isLoading)
    return drawer ? <ContentState busy title={copy('正在读取连接配置…')} /> : null;
  if (
    !created &&
    !access.isError &&
    access.data &&
    !access.data.tools.length &&
    !access.data.clients.length
  )
    return drawer ? (
      <ContentState
        title={copy('暂无可授权的工具')}
        description={copy('启用服务后可在此授权客户端。')}
      />
    ) : null;
  const disconnect = (c: Access) => (
    <DisconnectAccountButton
      name={c.client}
      disabled={revoke.isPending}
      detail={copy('此客户端将无法继续调用已授权的 MCP 工具。')}
      onConfirm={() => revoke.mutateAsync(c.id)}
    />
  );
  if (readOnly) {
    if (access.isError)
      return <LoadFailure title={copy('无法读取连接配置')} onRetry={access.refetch} />;
    if (!access.data) return null;
    return (
      <section className="mcp-provider-summary">
        <h2>{copy('MCP 工具')}</h2>
        <ul className="mcp-provider-tools">
          {access.data.tools.map((tool) => (
            <li key={tool.name}>
              <ListChecks size={16} aria-hidden />
              <span>{copy(tool.title)}</span>
              <code>{tool.name}</code>
            </li>
          ))}
        </ul>
        {!!access.data.clients.length && <h2>{copy('已授权客户端')}</h2>}
        {access.data.clients.map((c) => (
          <div className="mcp-client-heading mcp-provider-client" key={c.id}>
            <UserRound size={16} aria-hidden />
            <strong>{c.client}</strong>
          </div>
        ))}
      </section>
    );
  }
  const clientList = drawer && !adding && Boolean(access.data?.clients.length);
  const showForm = !missingPolicy && !created && !clientList && Boolean(access.data?.tools.length);
  function hideReceipt() {
    setCreated(null);
    create.reset();
  }
  if (created)
    return (
      <McpGrantReceipt
        key={created.id}
        grant={created}
        serviceName={serviceName}
        drawer={drawer}
        onIssuing={onIssuing}
        onDismiss={hideReceipt}
        onComplete={onComplete}
      />
    );
  const grantButton = (
    <>
      <Button
        variant="outlined"
        disabled={!tools.length || create.isPending}
        onClick={() => create.mutate(false)}
      >
        {copy('仅授权')}
      </Button>
      <Button
        type="primary"
        disabled={!tools.length || create.isPending}
        loading={create.isPending}
        onClick={() => create.mutate(true)}
      >
        {copy('授权并添加到 {{name}}', { name })}
      </Button>
    </>
  );
  const error = access.error ?? create.error ?? (drawer ? null : revoke.error);
  return (
    <section
      className={drawer ? 'mcp-sharing mcp-drawer-sharing' : 'plugin-setting-section mcp-sharing'}
    >
      <div className="mcp-sharing-content">
        <header className="mcp-sharing-intro">
          <h2 className="mcp-sharing-heading">
            {drawer
              ? clientList
                ? copy('已授权客户端')
                : copy(policy?.title ?? '授权本机客户端')
              : copy('通过 MCP 共享工具')}
          </h2>
          {!missingPolicy && clientList && !!access.data?.tools.length && (
            <Button
              size="small"
              variant="outlined"
              icon={<Plus size={14} />}
              onClick={() => setAdding(true)}
            >
              {copy('添加客户端')}
            </Button>
          )}
        </header>
        {drawer && showForm && (
          <p className="mcp-help">
            {copy(policy?.description ?? '选择这个客户端可以调用的工具。')}
          </p>
        )}
        {access.data && (
          <div className="mcp-share-form">
            {missingPolicy && (
              <StatusNotice as="p" role="alert" tone="error">
                {copy('当前入口不可用。')}
              </StatusNotice>
            )}
            {access.data.listenerError && (
              <StatusNotice as="p" tone="error" role="alert">
                {access.data.listenerError}
              </StatusNotice>
            )}
            {showForm && (
              <>
                <div className="mcp-client-field" role="group" aria-labelledby={clientInput}>
                  <strong id={clientInput}>
                    <Cable size={15} aria-hidden />
                    {copy('智能体客户端')}
                  </strong>
                  <McpFrameworkPicker
                    framework={mcpFrameworkForClient(name) ?? 'codex'}
                    disabled={create.isPending}
                    onChange={(next) => setName(mcpFrameworkNames[next])}
                  />
                  <p className="mcp-help">
                    {copy('将服务地址和访问凭证写入本机 {{name}} 的用户配置。', { name })}
                  </p>
                </div>
                {policy ? (
                  <fieldset disabled={create.isPending} className="mcp-permissions">
                    <legend className={drawer ? 'mcp-visually-hidden' : undefined}>
                      {copy(policy.title)}
                    </legend>
                    <div className="mcp-rights-frame">
                      <table className="mcp-rights">
                        <thead>
                          <tr>
                            <th scope="col">{copy(policy.scopeLabel)}</th>
                            <th scope="col">{copy('读取')}</th>
                            <th scope="col">{copy('写入')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {access.data.scopes?.map((s) => (
                            <tr key={s.kind + '/' + s.id}>
                              <th scope="row" title={s.kind + ' · ' + s.id}>
                                {s.label}
                                {drawer && <small>{copy(policy.kindLabel(s.kind))}</small>}
                              </th>
                              {(['read', 'write'] as const).map((right) => (
                                <td key={right}>
                                  <Checkbox
                                    disabled={right === 'write' && !s.writable}
                                    aria-label={
                                      s.label + ' ' + copy(right === 'read' ? '读取' : '写入')
                                    }
                                    checked={
                                      rights.find((r) => r.kind === s.kind && r.id === s.id)?.[
                                        right
                                      ] ?? false
                                    }
                                    onChange={(e) =>
                                      changeRight(s.kind, s.id, right, e.target.checked)
                                    }
                                  />
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </fieldset>
                ) : (
                  <fieldset disabled={create.isPending} className="mcp-tool-grants">
                    <legend>{copy('授权工具')}</legend>
                    <div className="mcp-tool-options">
                      {access.data.tools.map((t) => (
                        <Checkbox
                          key={t.name}
                          checked={selected.includes(t.name)}
                          onChange={(e) =>
                            setSelected((prev) =>
                              e.target.checked
                                ? [...prev, t.name]
                                : prev.filter((n) => n !== t.name)
                            )
                          }
                        >
                          <strong>{copy(t.title)}</strong>
                          {drawer && <small>{t.name}</small>}
                        </Checkbox>
                      ))}
                    </div>
                  </fieldset>
                )}
                {!drawer && <div className="mcp-grant-actions">{grantButton}</div>}
              </>
            )}
            {(!drawer || clientList) &&
              access.data.clients.map((c) => (
                <div className="mcp-granted-client" key={c.id}>
                  <div className="mcp-client-heading">
                    <span className="mcp-client-mark">
                      <UserRound size={18} aria-hidden />
                    </span>
                    <strong>{c.client}</strong>
                    <Tag variant="filled" color={c.active ? 'success' : 'default'}>
                      {copy(c.active ? '已授权' : '插件授权已失效')}
                    </Tag>
                    {drawer ? (
                      <ConfirmActionButton
                        type="text"
                        danger
                        confirmationTone="danger"
                        confirmTitle={copy('撤销 {{name}} 的授权？', { name: c.client })}
                        confirmLabel={copy('撤销授权')}
                        confirmContent={
                          <>
                            <p>{copy('此客户端将无法继续调用已授权的 MCP 工具。')}</p>
                            <ConfirmationDetails
                              rows={[
                                [copy('客户端'), c.client],
                                [copy('MCP 服务'), serviceName]
                              ]}
                            />
                          </>
                        }
                        disabled={revoke.isPending}
                        describeError={(error) => (error instanceof Error ? error.message : '')}
                        onConfirm={() => revoke.mutateAsync(c.id)}
                      >
                        {copy('撤销授权')}
                      </ConfirmActionButton>
                    ) : (
                      disconnect(c)
                    )}
                  </div>
                  <div className="mcp-client-rights">
                    <span className="mcp-client-rights-label">{copy('授权范围')}</span>
                    {c.scopes?.length ? (
                      c.scopes.map((s) => (
                        <div className="mcp-scope-line" key={s.kind + '/' + s.id}>
                          <strong>
                            {access.data.scopes?.find(
                              (scope) => scope.id === s.id && scope.kind === s.kind
                            )?.label ?? s.id}
                          </strong>
                          {s.read && <Tag variant="filled">{copy('读取')}</Tag>}
                          {s.write && <Tag variant="filled">{copy('写入')}</Tag>}
                        </div>
                      ))
                    ) : (
                      <ul>
                        {c.tools.map((n) => (
                          <li key={n}>
                            <ListChecks size={14} aria-hidden />
                            {copy(access.data.tools.find((t) => t.name === n)?.title ?? n)}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {c.active && (
                    <McpClientInstall
                      serviceName={serviceName}
                      id={c.id}
                      name={c.client}
                      installed={!!c.installedAt}
                      handshake={c.lastHandshake}
                      onIssuing={onIssuing}
                    />
                  )}
                  {c.url && (
                    <Disclosure className="mcp-client-details">
                      <Disclosure.Summary>
                        <QrCode size={15} aria-hidden />
                        {copy('连接地址二维码')}
                      </Disclosure.Summary>
                      <div className="mcp-client-endpoint">
                        <McpConnectionField
                          label={copy('服务地址')}
                          value={c.url}
                          copyLabel={copy('复制地址')}
                          onCopyError={() => setCopyFailed(true)}
                        />
                        <div className="mcp-qr-code">
                          <QRCode value={c.url} size={112} />
                        </div>
                      </div>
                    </Disclosure>
                  )}
                </div>
              ))}
            {copyFailed && (
              <StatusNotice as="p" tone="error" role="alert">
                {copy('复制失败，请手动复制')}
              </StatusNotice>
            )}
          </div>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error.message}{' '}
            {access.isError && (
              <Button onClick={() => void access.refetch()}>{copy('重试')}</Button>
            )}
          </StatusNotice>
        )}
      </div>
      {drawer && showForm && (
        <footer className="mcp-grant-footer">
          <span aria-live="polite">
            {policy
              ? policy.selectionLabel(rights)
              : copy('已选 {{count}} 项工具', { count: tools.length })}
          </span>
          <div className="mcp-grant-actions">
            {adding && (
              <Button
                className="keeco-decision-cancel"
                onClick={() => {
                  setSelected([]);
                  setRights([]);
                  setAdding(false);
                }}
                disabled={create.isPending}
              >
                {copy('取消')}
              </Button>
            )}
            {grantButton}
          </div>
        </footer>
      )}
    </section>
  );
}
