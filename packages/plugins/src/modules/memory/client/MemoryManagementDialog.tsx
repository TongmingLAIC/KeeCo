import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { Suspense, useContext, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Cable, ChevronRight, Radar, Server } from 'lucide-react';
import {
  Button,
  ContentState,
  ListItemButton,
  Modal,
  MultilineInput
} from '@keeco/components/basic';
import {
  mcpRegistrationCredentialDraft,
  mcpRegistrationWithoutCredentials,
  parseMcpRegistrationDocument,
  type McpRegisteredConnection,
  type McpRegistrationCredentialDraft,
  type McpRegistrationDocument,
  type McpRegistrationResult
} from '@keeco/contracts';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, isLocalOwner } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { McpManagementContentContext } from '@keeco/shared/pluginUI/catalogManagement';
import { linkeeMemConnection, memoryManagement, type MemoryLibraryRegistration } from '../public';
import { useMemoryLibraries } from './useMemoryLibraries';
import { MemoryConsoleGraphSettings } from './MemoryConsoleGraphSettings';
import './MemoryPluginOverview.css';

type Connection = Pick<MemoryLibraryRegistration, 'packageKey' | 'installationId' | 'name'>;
export type MemoryManagementTarget =
  | { kind: 'sharing' }
  | { kind: 'connections'; discover?: boolean }
  | { kind: 'connection'; connection: Connection };

export function MemoryManagementDialog({
  target,
  onClose
}: {
  target: MemoryManagementTarget;
  onClose(): void;
}) {
  const [connection, setConnection] = useState<Connection | undefined>(
    target.kind === 'connection' ? target.connection : undefined
  );
  const [credentialDrafts, setCredentialDrafts] = useState<
    Record<string, McpRegistrationCredentialDraft | undefined>
  >({});
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const [connectionFooter, setConnectionFooter] = useState<HTMLDivElement | null>(null);
  const Editor = useContext(McpManagementContentContext);
  const sharing = target.kind === 'sharing';
  const { libraries } = useMemoryLibraries(!!connection);
  const { user } = useAuth();
  const identity = JSON.stringify([user?.tenantId, authSubjectId(user)]);
  const library =
    !libraries.isError && connection
      ? libraries.data?.connections.find((row) => row.installationId === connection.installationId)
      : undefined;
  const toolCount = library?.availableToolCount;
  const title = copy(sharing ? '管理共享' : connection ? '连接设置' : '连接其他服务端');
  const loading = <ContentState busy title={copy('正在读取连接配置…')} />;
  return (
    <Modal
      open={open}
      afterClose={onClose}
      overlaySize="form"
      title={title}
      footer={sharing || connection ? null : <div ref={setConnectionFooter} />}
      rootClassName="memory-management-dialog"
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: !busy }}
      onCancel={() => {
        if (!busy) setOpen(false);
      }}
    >
      {connection && target.kind === 'connections' && (
        <Button
          type="text"
          size="small"
          icon={<ArrowLeft size={14} />}
          onClick={() => setConnection(undefined)}
        >
          {copy('返回服务列表')}
        </Button>
      )}
      {toolCount !== undefined && (
        <StatusNotice as="p" tone="success" role="status">
          {copy('服务已连接，可用工具 {{count}} 个。', { count: toolCount })}
        </StatusNotice>
      )}
      {sharing || connection ? (
        <Suspense fallback={loading}>
          {!Editor ? (
            <ContentState title={copy('视图暂不可用')} />
          ) : sharing ? (
            <Editor
              kind="sharing"
              packageKey={memoryManagement.key}
              installationId={memoryManagement.key}
              onIssuing={setBusy}
              onComplete={() => setOpen(false)}
            />
          ) : (
            connection && (
              <Editor
                key={connection.installationId}
                kind="connection"
                packageKey={connection.packageKey}
                installationId={connection.installationId}
                componentId={'mcp:' + linkeeMemConnection.serverName}
                credentials={credentialDrafts[connection.installationId]}
              />
            )
          )}
        </Suspense>
      ) : (
        <MemoryConnectionList
          discoverInitially={target.kind === 'connections' && !!target.discover}
          footer={connectionFooter}
          onSelect={setConnection}
          onRegistered={(rows, config) =>
            setCredentialDrafts((current) => ({
              ...current,
              ...Object.fromEntries(
                rows.map((row) => [row.installationId, mcpRegistrationCredentialDraft(config, row)])
              )
            }))
          }
          onBusy={setBusy}
        />
      )}
      {library && !library.hostedMemory && (
        <MemoryConsoleGraphSettings
          key={JSON.stringify([identity, library.installationId, library.serverOrigin])}
          identity={identity}
          installationId={library.installationId}
        />
      )}
    </Modal>
  );
}

function MemoryConnectionList({
  discoverInitially,
  footer,
  onSelect,
  onRegistered,
  onBusy
}: {
  discoverInitially: boolean;
  footer: HTMLDivElement | null;
  onSelect(row: Connection): void;
  onRegistered(rows: McpRegisteredConnection[], config: McpRegistrationDocument): void;
  onBusy(busy: boolean): void;
}) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const local = isLocalOwner(user);
  const { libraries } = useMemoryLibraries();
  const connections = libraries.data?.connections?.filter((row) => !row.hostedMemory) ?? [];
  const [discover, setDiscover] = useState(discoverInitially && local);
  const [config, setConfig] = useState('');
  const [validation, setValidation] = useState('');
  const inputId = useId();
  const formId = inputId + '-form';
  const receipt = useRef<{ config: string; key: string } | null>(null);
  const pendingDocument = useRef<McpRegistrationDocument | null>(null);
  const client = useQueryClient();
  const scan = useQuery({
    queryKey: ['linkeemem-peers', user?.tenantId, owner],
    queryFn: ({ signal }) =>
      apiGet<{ peers: { endpoint: string }[] }>('/api/v1/standard-plugins/builtins/memory/peers', {
        signal
      }),
    enabled: local && discover && !!owner,
    retry: false,
    refetchOnWindowFocus: false
  });
  const register = useMutation({
    mutationFn: async (document: McpRegistrationDocument) => {
      const serialized = JSON.stringify(document);
      if (receipt.current?.config !== serialized)
        receipt.current = {
          config: serialized,
          key: createClientIdempotencyKey('linkeemem-connection')
        };
      const result = await apiCommand<McpRegistrationResult>(
        '/api/v1/standard-plugins/mcp-registrations',
        {
          ...document,
          integration: linkeeMemConnection.serverName,
          idempotencyKey: receipt.current.key
        }
      );
      return result.plugins;
    },
    onMutate: () => onBusy(true),
    onSuccess: async (rows) => {
      if (pendingDocument.current) onRegistered(rows, pendingDocument.current);
      setConfig('');
      receipt.current = null;
      await Promise.all(
        [['custom-mcp-connectors'], ['plugin-installations'], ['mcp-registry']].map((queryKey) =>
          client.invalidateQueries({ queryKey })
        )
      );
      if (rows.length === 1) onSelect(rows[0]!);
    },
    onSettled: () => {
      pendingDocument.current = null;
      onBusy(false);
    }
  });
  function submit() {
    if (pendingDocument.current) return;
    const document = parseMcpRegistrationDocument(config);
    if (
      !document ||
      Object.values(document.mcpServers).some(
        (server) => !('url' in server) || server.type === 'sse'
      )
    ) {
      setValidation(copy('请输入包含 mcpServers 对象的 LinkeeMem HTTP 配置。'));
      return;
    }
    pendingDocument.current = document;
    register.mutate(mcpRegistrationWithoutCredentials(document));
  }
  return (
    <div className="memory-connection-picker">
      <form
        id={formId}
        className="memory-address-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!register.isPending) submit();
        }}
      >
        <label htmlFor={inputId}>{copy('MCP 配置（JSON）')}</label>
        <MultilineInput
          id={inputId}
          required
          value={config}
          disabled={register.isPending}
          rows={8}
          monospace
          spellCheck={false}
          placeholder={JSON.stringify(
            {
              mcpServers: { linkeemem: { type: 'streamableHttp', url: 'https://example.com/mcp' } }
            },
            null,
            2
          )}
          aria-describedby={inputId + '-hint'}
          aria-invalid={!!validation}
          onChange={(e) => {
            setConfig(e.target.value);
            setValidation('');
            register.reset();
          }}
        />
        <p id={inputId + '-hint'}>{copy('粘贴包含 mcpServers 的 JSON。请求头会填入连接授权。')}</p>
        {(validation || register.isError) && (
          <StatusNotice as="p" tone="error" role="alert">
            {validation || copy('无法配置连接。请检查地址和权限，远程服务须使用 HTTPS。')}
          </StatusNotice>
        )}
      </form>
      {local && (
        <section className="memory-dialog-section">
          <header>
            <h3>
              <Radar size={16} aria-hidden />
              {copy('本机发现')}
            </h3>
            <Button
              size="small"
              variant="outlined"
              disabled={register.isPending || scan.isFetching}
              onClick={() => {
                if (discover) void scan.refetch();
                else setDiscover(true);
              }}
            >
              {copy('检测本机服务')}
            </Button>
          </header>
          {discover &&
            (scan.isFetching ? (
              <p role="status">{copy('正在检测本机服务…')}</p>
            ) : scan.isError ? (
              <LoadFailure title={copy('无法检测本机记忆服务')} onRetry={scan.refetch} />
            ) : scan.data?.peers?.length ? (
              <ul>
                {scan.data.peers.map(({ endpoint }) => (
                  <li key={endpoint}>
                    <Button
                      disabled={register.isPending}
                      onClick={() => {
                        setConfig(
                          JSON.stringify(
                            {
                              mcpServers: { LinkeeMem: { type: 'streamableHttp', url: endpoint } }
                            },
                            null,
                            2
                          )
                        );
                        setValidation('');
                        register.reset();
                        document.getElementById(inputId)?.focus();
                      }}
                    >
                      <Server size={16} aria-hidden />
                      <code>{endpoint}</code>
                      <span>{copy('选用')}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status">{copy('本机未发现其他 LinkeeMem 服务。')}</p>
            ))}
        </section>
      )}
      {(connections.length > 0 || libraries.isError) && (
        <section className="memory-dialog-section" aria-labelledby={inputId + '-services'}>
          <header>
            <h3 id={inputId + '-services'}>
              <Cable size={16} aria-hidden />
              {copy('已配置的服务')}
            </h3>
          </header>
          {libraries.isError ? (
            <LoadFailure title={copy('无法读取独立记忆库')} onRetry={libraries.refetch} />
          ) : (
            <ul>
              {connections.map((row) => {
                const host = row.serverOrigin && URL.parse(row.serverOrigin)?.host;
                const connected = row.availableToolCount !== undefined;
                const detailsId = inputId + '-' + row.installationId;
                return (
                  <li key={row.installationId}>
                    <ListItemButton
                      variant="navigation"
                      className="memory-configured-service"
                      aria-label={row.name}
                      aria-describedby={detailsId}
                      disabled={register.isPending}
                      onClick={() => onSelect(row)}
                    >
                      <span className="memory-configured-service-icon" aria-hidden="true">
                        <Server size={16} />
                      </span>
                      <span className="memory-configured-service-identity">
                        <span>{row.name}</span>
                        {host && <small>{host}</small>}
                      </span>
                      <span
                        id={detailsId}
                        className="memory-configured-service-status"
                        data-connected={connected}
                      >
                        {copy(connected ? '已连接' : '未连接')}
                      </span>
                      <ChevronRight size={15} aria-hidden />
                    </ListItemButton>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
      {footer &&
        createPortal(
          <Button
            form={formId}
            htmlType="submit"
            type="primary"
            loading={register.isPending}
            disabled={!config.trim()}
          >
            {copy('保存并配置授权')} <ArrowRight size={14} aria-hidden />
          </Button>,
          footer
        )}
    </div>
  );
}
