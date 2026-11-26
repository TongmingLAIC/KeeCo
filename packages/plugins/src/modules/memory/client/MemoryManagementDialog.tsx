import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { Suspense, useContext, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, Cable, ChevronRight, Radar, Server } from 'lucide-react';
import { Button, ContentState, Input, Modal } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { McpManagementContentContext } from '@keeco/shared/pluginUI/catalogManagement';
import { linkeeMemConnection, memoryManagement, type MemoryLibraryRegistration } from '../public';
import { useMemoryLibraries } from './useMemoryLibraries';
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
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(true);
  const Editor = useContext(McpManagementContentContext);
  const sharing = target.kind === 'sharing';
  const { libraries } = useMemoryLibraries(!!connection);
  const toolCount =
    !libraries.isError && connection
      ? libraries.data?.connections.find((row) => row.installationId === connection.installationId)
          ?.availableToolCount
      : undefined;
  const title = copy(sharing ? '管理共享' : connection ? '连接设置' : '连接其他服务端');
  const loading = <ContentState busy title={copy('正在读取连接配置…')} />;
  return (
    <Modal
      open={open}
      afterClose={onClose}
      overlaySize="form"
      title={title}
      footer={null}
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
              />
            )
          )}
        </Suspense>
      ) : (
        <MemoryConnectionList
          discoverInitially={target.kind === 'connections' && !!target.discover}
          onSelect={setConnection}
          onBusy={setBusy}
        />
      )}
    </Modal>
  );
}

function MemoryConnectionList({
  discoverInitially,
  onSelect,
  onBusy
}: {
  discoverInitially: boolean;
  onSelect(row: Connection): void;
  onBusy(busy: boolean): void;
}) {
  const { user } = useAuth();
  const owner = authSubjectId(user);
  const local = user?.kind === 'local-owner';
  const { libraries } = useMemoryLibraries();
  const connections = libraries.data?.connections?.filter((row) => !row.hostedMemory) ?? [];
  const [discover, setDiscover] = useState(discoverInitially && local);
  const [address, setAddress] = useState('');
  const [validation, setValidation] = useState('');
  const inputId = useId();
  const receipt = useRef<{ url: string; key: string } | null>(null);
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
    mutationFn: async (url: URL) => {
      if (receipt.current?.url !== url.href)
        receipt.current = {
          url: url.href,
          key: createClientIdempotencyKey('linkeemem-connection')
        };
      const result = await apiCommand<{ plugin: Connection }>(
        '/api/v1/standard-plugins/mcp-registrations',
        {
          name: ('LinkeeMem · ' + url.host).slice(0, 100),
          url: url.href,
          transport: 'streamable-http',
          integration: linkeeMemConnection.serverName,
          idempotencyKey: receipt.current.key
        }
      );
      return result.plugin;
    },
    onMutate: () => onBusy(true),
    onSuccess: async (row) => {
      await Promise.all(
        [['custom-mcp-connectors'], ['plugin-installations'], ['mcp-registry']].map((queryKey) =>
          client.invalidateQueries({ queryKey })
        )
      );
      onSelect(row);
    },
    onSettled: () => onBusy(false)
  });
  function submit() {
    const url = URL.parse(address.trim());
    if (
      !url ||
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      setValidation(copy('请输入完整的 MCP 服务地址，凭据请在下一步填写。'));
      return;
    }
    if (
      url.protocol === 'http:' &&
      !['localhost', '[::1]'].includes(url.hostname) &&
      !/^127(?:\.\d+){3}$/.test(url.hostname)
    ) {
      setValidation(copy('远程服务须使用 HTTPS，本机回环地址可使用 HTTP。'));
      return;
    }
    register.mutate(url);
  }
  return (
    <div className="memory-connection-picker">
      <form
        className="memory-address-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!register.isPending) submit();
        }}
      >
        <label htmlFor={inputId}>{copy('MCP 服务地址')}</label>
        <Input
          id={inputId}
          type="url"
          required
          value={address}
          disabled={register.isPending}
          placeholder="https://example.com/mcp"
          aria-describedby={inputId + '-hint'}
          aria-invalid={!!validation}
          onChange={(e) => {
            setAddress(e.target.value);
            setValidation('');
            register.reset();
          }}
        />
        <p id={inputId + '-hint'}>
          {copy('填写服务方提供的完整 MCP 端点。下一步核对允许的 IP，并按服务要求配置凭据。')}
        </p>
        {(validation || register.isError) && (
          <StatusNotice as="p" tone="error" role="alert">
            {validation || copy('无法配置连接。请检查地址和权限，远程服务须使用 HTTPS。')}
          </StatusNotice>
        )}
        <Button
          htmlType="submit"
          type="primary"
          loading={register.isPending}
          disabled={!address.trim()}
        >
          {copy('保存并配置授权')} <ArrowRight size={14} aria-hidden />
        </Button>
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
                    <button
                      type="button"
                      disabled={register.isPending}
                      onClick={() => {
                        setAddress(endpoint);
                        setValidation('');
                        register.reset();
                        document.getElementById(inputId)?.focus();
                      }}
                    >
                      <Server size={16} aria-hidden />
                      <code>{endpoint}</code>
                      <span>{copy('选用')}</span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status">{copy('本机未发现其他 LinkeeMem 服务。')}</p>
            ))}
        </section>
      )}
      {(connections.length > 0 || libraries.isError) && (
        <section className="memory-dialog-section">
          <header>
            <h3>
              <Cable size={16} aria-hidden />
              {copy('已配置的服务')}
            </h3>
          </header>
          {libraries.isError ? (
            <LoadFailure title={copy('无法读取独立记忆库')} onRetry={libraries.refetch} />
          ) : (
            <ul>
              {connections.map((row) => (
                <li key={row.installationId}>
                  <button type="button" disabled={register.isPending} onClick={() => onSelect(row)}>
                    <span>{row.name}</span>
                    {row.serverOrigin && <small>{row.serverOrigin}</small>}
                    <ChevronRight size={15} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
