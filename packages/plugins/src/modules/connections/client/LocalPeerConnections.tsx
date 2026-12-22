import { pluginDialogSlots } from '@keeco/components/advanced/market/PluginWorkspaceDialog';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ConnectAccountRow,
  ConnectionActionButton,
  PluginConnectionIdentity,
  PluginConnectionSection,
  PluginConnectionMessage
} from '@keeco/components/advanced/market/PluginAccountRow';
import {
  Activity,
  Ellipsis,
  History,
  Monitor,
  MonitorSmartphone,
  Smartphone,
  Plus,
  Settings2,
  Share2,
  Wifi
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useRef, useState, type ReactNode } from 'react';
import {
  useQuery,
  useQueryClient,
  useInfiniteQuery,
  type InfiniteData
} from '@tanstack/react-query';
import { peerErrorMessage, type PeerConnectionsStatus } from '@keeco/contracts';
import {
  Alert,
  Button,
  Checkbox,
  Dropdown,
  HighImpactActionButton,
  IconButton,
  InputNumber,
  Modal,
  ProductStatus,
  Select
} from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './LocalPeerConnections.css';
import { ConnectionIdentity } from './ConnectionInvitation';
import { usePeerRecovery } from './usePeerRecovery';
import { pairingComplete, refreshPeerDirectories } from './peerConnectionFlow';
import { PeerContentGrant, type PeerContentGrantTarget } from './PeerContentGrant';
import { PeerNetworkDialog } from './PeerNetworkDialog';
import { PeerConnectDialog } from './PeerConnectDialog';
import { MobilePeerDetails } from './MobilePeerDetails';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { PeerPairingStatus, PeerConnectionStatus } from './PeerPairingStatus';
import { usePeerSessionDirectory } from './usePeerSessionDirectory';
import { peerDeviceStatus, peerSessionStatus } from './peerSessionPresentation';

const handoffKindLabels = {
  document: '文档',
  artifact: '生成的文件',
  memory: '记忆',
  session: '会话'
};

const endpoint = '/api/v1/connectors/devices/lan/';
const command = <T,>(action: string, body: unknown = {}) =>
  apiRequest<T>(endpoint + action, { method: 'POST', body });
type SyncResourcePage = {
  resources: { id: string; name: string }[];
  hasMore: boolean;
  nextCursor: string | null;
};

export function LocalPeerConnections({
  unavailableAction = null,
  connectOnOpen = false,
  detailOnOpen = null,
  showCurrentDevice = false
}: {
  unavailableAction?: ReactNode;
  connectOnOpen?: boolean;
  detailOnOpen?: string | null;
  showCurrentDevice?: boolean;
} = {}) {
  useInterfaceLanguage();
  const client = useQueryClient();
  const directory = usePeerSessionDirectory();
  const checking = useRef(new Set<string>());
  const [checks, setChecks] = useState<
    Record<string, { pending: boolean; error?: string; message?: string }>
  >({});
  const [detailId, setDetailId] = useState(connectOnOpen ? null : detailOnOpen);
  const query = useQuery({
    queryKey: ['local-peer-connections'],
    networkMode: 'always',
    queryFn: () => command<PeerConnectionsStatus>('status'),
    retry: false,
    refetchInterval: (q) => (q.state.data?.available ? 5000 : false)
  });
  const [dialog, setDialog] = useState<'grant' | 'revoke' | 'certificate' | null>(null);
  const [fileTarget, setFileTarget] = useState<PeerContentGrantTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(connectOnOpen);
  const connectButton = useRef<HTMLButtonElement>(null);
  const [networkPairId, setNetworkPairId] = useState<string>();
  const [pairingId, setPairingId] = useState('');
  const [grantAction, setGrantAction] = useState<
    | 'device.status.read'
    | 'agent-groups.read'
    | 'task.execute'
    | 'resource.sync'
    | 'resource.handoff'
    | 'session.access'
  >('device.status.read');
  const [sessionActions, setSessionActions] = useState<
    ('read' | 'input.submit' | 'control.stop' | 'approval.respond' | 'attachment.submit')[]
  >(['read']);
  const [syncImport, setSyncImport] = useState(false);
  const [syncKind, setSyncKind] = useState<
    'session' | 'artifact' | 'model-config' | 'document' | 'memory'
  >('session');
  const [syncResources, setSyncResources] = useState<string[]>([]);
  const syncCatalog = useInfiniteQuery<
    SyncResourcePage,
    Error,
    InfiniteData<SyncResourcePage>,
    string[],
    string | null
  >({
    queryKey: ['peer-sync-resources', syncKind],
    enabled:
      dialog === 'grant' &&
      ['resource.sync', 'resource.handoff', 'session.access'].includes(grantAction),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    queryFn: ({ pageParam }) =>
      command<{
        resources: { id: string; name: string }[];
        hasMore: boolean;
        nextCursor: string | null;
      }>('sync-resources', {
        resourceKind: syncKind,
        cursor: pageParam
      }),
    retry: false
  });
  const [taskCalls, setTaskCalls] = useState(4);
  const [taskSeconds, setTaskSeconds] = useState(60);
  const [taskBudget, setTaskBudget] = useState(100);
  const [taskTools, setTaskTools] = useState<string[]>([]);
  const [taskRespond, setTaskRespond] = useState(false);
  const [taskApproval, setTaskApproval] = useState<'on_demand' | 'always_ask'>('on_demand');
  const taskCapabilities = useQuery({
    queryKey: ['peer-task-capabilities'],
    enabled:
      (dialog === 'grant' && grantAction === 'task.execute') ||
      Boolean(query.data?.pairs.some((p) => p.grants.some((g) => g.action === 'task.execute'))),
    queryFn: () =>
      apiRequest<{
        capabilities: { id: string; capability: string; title: string; registered: boolean }[];
      }>('/api/v1/account/permission-activity'),
    retry: false
  });
  const [ttl, setTtl] = useState(3600);
  const checkPair = async (id: string) => {
    if (checking.current.has(id)) return;
    checking.current.add(id);
    setChecks((previous) => ({ ...previous, [id]: { pending: true } }));
    try {
      await command('check-connection', { pairingId: id });
      setChecks((previous) => ({
        ...previous,
        [id]: { pending: false, message: interfaceCopy('连接正常') }
      }));
    } catch (cause) {
      setChecks((previous) => ({
        ...previous,
        [id]: {
          pending: false,
          error: cause instanceof Error ? cause.message : interfaceCopy('连接检查失败')
        }
      }));
    } finally {
      checking.current.delete(id);
      void query.refetch();
      const deviceId = query.data?.pairs.find((pair) => pair.id === id)?.peerDeviceId;
      if (deviceId) void directory.refreshDevice(deviceId);
    }
  };
  const close = () => {
    if (!busy) {
      setDialog(null);
      setError('');
    }
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作未完成');
    } finally {
      setBusy(false);
      await query.refetch();
      await refreshPeerDirectories(client);
    }
  };
  const open = (next: typeof dialog, id = '') => {
    setDialog(next);
    setPairingId(id);
    setError('');
    setNotice('');
  };
  usePeerRecovery(client, query.isError ? undefined : query.data, query.refetch);
  const data = query.data;
  if (!query.isError && data?.error === 'plugin_unavailable' && unavailableAction)
    return unavailableAction;
  if (!data) {
    const unsupported =
      query.error instanceof ApiError &&
      (query.error.status === 404 || apiProblemCode(query.error) === 'plugin_unavailable');
    const failed = query.isError && !unsupported;
    return (
      <PluginConnectionSection title={interfaceCopy('其他设备')}>
        <PluginConnectionMessage
          error={failed}
          action={
            unsupported
              ? unavailableAction
              : failed && (
                  <Button
                    variant="outlined"
                    loading={query.isFetching}
                    onClick={() => void query.refetch()}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                )
          }
        >
          {interfaceCopy(
            query.isPending ? '正在读取设备…' : failed ? '连接状态读取失败' : '连接服务不可用'
          )}
        </PluginConnectionMessage>
      </PluginConnectionSection>
    );
  }
  const canGrant = (action: string) =>
    (action !== 'agent-groups.read' || data.agentGroupDirectoryAvailable) &&
    (!data.grantActions || data.grantActions.some((supported) => supported === action));
  const listening = data.listener === 'listening';
  const stamp = (value: string) => new Date(value).toLocaleString();
  const change = (action: string, body: unknown) =>
    void run(async () => {
      await command(action, body);
    });
  const currentPair = (pair: PeerConnectionsStatus['pairs'][number]) =>
    pair.revocationPending || pair.state === 'pending' || pair.state === 'paired';
  const currentPairs = data.pairs.filter(currentPair);
  const directoryFailed =
    directory.enabled && directory.isError && currentPairs.some(pairingComplete);
  const detail =
    data.clientOnly &&
    !query.isError &&
    currentPairs.find(
      (pair) => pair.id === detailId && pairingComplete(pair) && !pair.revocationPending
    );
  const canConfigureNetwork = data.remoteAvailable && !query.isError;
  const networkPair =
    canConfigureNetwork && networkPairId
      ? currentPairs.find(
          (pair) => pair.id === networkPairId && pairingComplete(pair) && !pair.revocationPending
        )
      : undefined;
  const history = data.pairs.filter((pair) => !currentPair(pair));
  const renderPair = (pair: PeerConnectionsStatus['pairs'][number]) => (
    <article key={pair.id} aria-label={pair.label}>
      <Disclosure
        className="plugin-connection-disclosure"
        open={
          pair.state === 'pending' || (showCurrentDevice && pairingComplete(pair))
            ? true
            : undefined
        }
      >
        <Disclosure.Summary>
          <PluginConnectionIdentity
            name={pair.label}
            icon={<MonitorSmartphone size={18} />}
            status={
              <>
                <PeerConnectionStatus pair={pair} />
                {pairingComplete(pair) &&
                  directory.data?.groups.find((group) => group.deviceId === pair.peerDeviceId) && (
                    <span className="local-peer-live-status">
                      {interfaceCopy(
                        directory.isError
                          ? '状态未更新'
                          : peerDeviceStatus(
                              directory.data.groups.find(
                                (group) => group.deviceId === pair.peerDeviceId
                              )!
                            )
                      )}
                    </span>
                  )}
              </>
            }
          />
        </Disclosure.Summary>
        <div className="local-peer-device-details">
          {pairingComplete(pair) && directory.enabled && !directory.isError && (
            <div className="local-peer-access">
              <h3>{interfaceCopy('我可访问')}</h3>
              {(() => {
                const group = directory.data?.groups.find(
                  (group) => group.deviceId === pair.peerDeviceId
                );
                if (group?.sessionsState === 'unavailable' && group.state !== 'blocked') {
                  return (
                    <StatusNotice as="div" tone="error" role="alert">
                      {interfaceCopy('设备会话读取失败')}{' '}
                      <Button
                        type="text"
                        size="small"
                        loading={directory.refreshingDevices.has(pair.peerDeviceId)}
                        onClick={() => void directory.refreshDevice(pair.peerDeviceId)}
                      >
                        {interfaceCopy('重试')}
                      </Button>
                    </StatusNotice>
                  );
                }
                return group?.state === 'available' && group.sessions.length ? (
                  <Link to={`/?homeDevice=${encodeURIComponent(pair.peerDeviceId)}`}>
                    {interfaceCopy('查看会话')} · {group.sessions.length}
                  </Link>
                ) : (
                  <StatusNotice as="p" tone={group ? 'info' : 'loading'}>
                    {interfaceCopy(group ? peerSessionStatus(group)! : '正在读取会话…')}
                  </StatusNotice>
                );
              })()}
            </div>
          )}
          {pair.state === 'paired' && pair.connection && (
            <StatusNotice as="p" tone="warning" role="status">
              {interfaceCopy(
                pair.connection.state === 'connecting'
                  ? '正在连接…'
                  : pair.connection.state === 'blocked'
                    ? pair.connection.error
                      ? '连接已停止，请检查身份或访问权限（{{v0}}）'
                      : '连接已停止，请检查身份或访问权限'
                    : pair.connection.state === 'unavailable'
                      ? pair.connection.error
                        ? '暂时无法连接，可重试检查连接（{{v0}}）'
                        : '暂时无法连接，可重试检查连接'
                      : pair.connection.path === 'webrtc-direct'
                        ? '最近通过直连访问'
                        : pair.connection.path === 'wss-relay'
                          ? '最近通过连接服务访问'
                          : '最近通过附近网络访问',
                pair.connection.error ? { v0: peerErrorMessage(pair.connection.error) } : undefined
              )}
              {' · '}
              {new Date(pair.connection.observedAt).toLocaleTimeString()}
            </StatusNotice>
          )}
          {pair.state === 'pending' && (!data.clientOnly || pair.direction === 'outgoing') && (
            <PeerPairingStatus
              pair={pair}
              clientOnly={data.clientOnly}
              localDeviceLabel={deviceLabel}
              busy={busy}
              ownerSessionAccessAvailable={data.ownerSessionAccessAvailable}
              onDecide={(approve, useOwnerSessions) =>
                change('decide', {
                  pairingId: pair.id,
                  approve,
                  ...(useOwnerSessions ? { useOwnerSessions } : {})
                })
              }
            />
          )}
          {checks[pair.id]?.error && (
            <StatusNotice as="p" tone="error" role="alert">
              {checks[pair.id]!.error}
            </StatusNotice>
          )}
          {checks[pair.id]?.message && (
            <StatusNotice as="p" tone="info" role="status">
              {checks[pair.id]!.message}
            </StatusNotice>
          )}
          {pairingComplete(pair) && !data.clientOnly && (
            <h3 className="local-peer-access-heading">{interfaceCopy('共享给此设备')}</h3>
          )}
          {pairingComplete(pair) && pair.useOwnerSessions && !data.clientOnly && (
            <p>{interfaceCopy('此设备可用你的账号访问会话。')}</p>
          )}
          <div className="local-peer-actions">
            {pair.revocationPending && (
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => change('sync', { pairingId: pair.id })}
              >
                {interfaceCopy('重试断开')}
              </Button>
            )}
            {pairingComplete(pair) && (
              <>
                {data.clientOnly && !pair.revocationPending && (
                  <Button
                    variant="outlined"
                    disabled={busy || query.isError}
                    onClick={() => setDetailId(pair.id)}
                  >
                    {interfaceCopy('设备详情')}
                  </Button>
                )}
                {!data.clientOnly && (
                  <Dropdown
                    trigger={['click']}
                    menu={{
                      items: [
                        { key: 'files', label: interfaceCopy('项目文件') },
                        { key: 'session.access', label: interfaceCopy('会话访问') },
                        { key: 'resource.sync', label: interfaceCopy('内容同步') },
                        { key: 'task.execute', label: interfaceCopy('任务执行') },
                        { key: 'resource.handoff', label: interfaceCopy('转移内容') },
                        { key: 'agent-groups.read', label: interfaceCopy('读取本机智能体群目录') },
                        { key: 'device.status.read', label: interfaceCopy('查看设备状态') }
                      ].filter(
                        ({ key }) =>
                          (key !== 'session.access' || !pair.useOwnerSessions) &&
                          canGrant(key === 'files' ? 'project.files.read' : key)
                      ),
                      onClick: ({ key }) => {
                        if (key === 'files') {
                          setFileTarget({
                            pairingId: pair.id,
                            deviceId: data.device!.deviceId,
                            label: pair.label
                          });
                          return;
                        }
                        setGrantAction(key as typeof grantAction);
                        setSyncKind(key === 'resource.handoff' ? 'document' : 'session');
                        setSyncResources([]);
                        setSyncImport(false);
                        setSessionActions(['read']);
                        setTaskTools([]);
                        setTaskRespond(false);
                        setTaskApproval('on_demand');
                        setTaskCalls(4);
                        setTaskSeconds(60);
                        setTaskBudget(100);
                        setTtl(3600);
                        open('grant', pair.id);
                      }
                    }}
                  >
                    <Button
                      type={showCurrentDevice ? 'default' : 'primary'}
                      icon={showCurrentDevice ? undefined : <Share2 size={16} />}
                      disabled={busy}
                    >
                      {interfaceCopy('共享本机内容')}
                    </Button>
                  </Dropdown>
                )}
                <Button
                  variant="outlined"
                  icon={<Activity size={16} aria-hidden />}
                  loading={checks[pair.id]?.pending}
                  disabled={busy || checks[pair.id]?.pending}
                  onClick={() => void checkPair(pair.id)}
                >
                  {interfaceCopy(checks[pair.id]?.pending ? '正在检查…' : '检查连接')}
                </Button>
                <Dropdown
                  trigger={['click']}
                  menu={{
                    items: [
                      ...(canConfigureNetwork && !pair.revocationPending
                        ? [{ key: 'network', label: interfaceCopy('跨网络连接') }]
                        : []),
                      { key: 'disconnect', label: interfaceCopy('断开设备'), danger: true }
                    ],
                    onClick: ({ key }) => {
                      if (key === 'network') setNetworkPairId(pair.id);
                      else if (key === 'disconnect') open('revoke', pair.id);
                    }
                  }}
                >
                  <IconButton
                    label={interfaceCopy('更多操作')}
                    icon={<Ellipsis size={18} />}
                    aria-haspopup="menu"
                    disabled={busy || checks[pair.id]?.pending}
                  />
                </Dropdown>
                {!data.clientOnly &&
                  !pair.useOwnerSessions &&
                  !pair.grants.some(
                    (grant) => !grant.revoked && Date.parse(grant.expiresAt) > Date.now()
                  ) && <p>{interfaceCopy('未允许此设备访问本机内容')}</p>}
              </>
            )}
            {pair.state === 'pending' && pair.direction === 'outgoing' && (
              <Button
                variant="outlined"
                danger
                disabled={busy}
                onClick={() => open('revoke', pair.id)}
              >
                {interfaceCopy('取消连接')}
              </Button>
            )}
          </div>
          {pair.networkStopped && (
            <StatusNotice tone="neutral" role="status">
              {interfaceCopy('已停止跨网络连接。')}
            </StatusNotice>
          )}
          {pair.networkNegotiating && (
            <StatusNotice tone="info" role="status">
              {interfaceCopy(
                pair.direction === 'incoming'
                  ? '请在另一台设备上允许连接，并保持织星打开。'
                  : '正在等待对方允许连接。双方已允许时，请保持电脑在线，手机会自动重试。'
              )}
            </StatusNotice>
          )}
          {pair.state === 'paired' &&
            (pair.networkAutoRenew || pair.networkExpiresAt) &&
            pair.connectionMode !== 'lan-only' && (
              <div className="local-peer-grant">
                <span>
                  {interfaceCopy(
                    pair.connectionMode === 'direct-preferred'
                      ? '跨网络 · 自动直连'
                      : '跨网络 · 通过连接服务'
                  )}
                </span>
                {pair.networkAutoRenew && (
                  <span>
                    {interfaceCopy(
                      pair.networkMutualAutoRenew
                        ? '双方已开启自动续期'
                        : '仅本机持续允许，连接时长取决于对方许可'
                    )}
                  </span>
                )}
                {!pair.networkMutualAutoRenew && pair.networkExpiresAt && (
                  <>
                    <span>
                      {interfaceCopy('{{date}} 到期', { date: stamp(pair.networkExpiresAt) })}
                    </span>
                    {Date.parse(pair.networkExpiresAt) <= Date.now() && (
                      <>
                        <ProductStatus domain="device" value="expired" />
                        {canConfigureNetwork &&
                          pairingComplete(pair) &&
                          !pair.revocationPending && (
                            <Button
                              variant="outlined"
                              disabled={busy}
                              onClick={() => setNetworkPairId(pair.id)}
                            >
                              {interfaceCopy('续期许可')}
                            </Button>
                          )}
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          {pair.grants.map((grant) => (
            <div className="local-peer-grant" key={grant.id}>
              <span>
                {grant.action === 'project.files.read'
                  ? `${grant.purpose} / ${grant.scope?.pathPrefix || interfaceCopy('根目录')} · ${interfaceCopy('只读')}`
                  : grant.action === 'task.execute'
                    ? `${interfaceCopy('任务执行')} · ${grant.execution?.maxCalls ?? 0} ${interfaceCopy('次调用')} · ${Math.floor((grant.execution?.runDeadlineMs ?? 0) / 1000)} ${interfaceCopy('秒')}`
                    : grant.action === 'resource.sync'
                      ? `${interfaceCopy('内容同步')} · ${grant.sync?.resourceIds.length ?? 0} ${interfaceCopy('项')}`
                      : grant.action === 'session.access'
                        ? `${interfaceCopy('会话访问')} · ${grant.session?.sessionIds.length ?? 0} ${interfaceCopy('项')}`
                        : grant.action === 'resource.handoff'
                          ? `${interfaceCopy('转移内容')} · ${interfaceCopy(grant.handoff ? handoffKindLabels[grant.handoff.resourceKind] : '未知')} · ${grant.handoff?.resourceIds.length ?? 0} ${interfaceCopy('项')}`
                          : grant.action === 'agent-groups.read'
                            ? interfaceCopy('读取本机智能体群目录')
                            : interfaceCopy('查看设备状态')}
              </span>
              {grant.execution && (
                <span>
                  {grant.execution.capabilities?.length
                    ? grant.execution.capabilities
                        .map((id) =>
                          interfaceCopy(
                            taskCapabilities.data?.capabilities.find((c) => c.capability === id)
                              ?.title ?? interfaceCopy('暂时无法读取工具名称')
                          )
                        )
                        .join('、')
                    : interfaceCopy('无工具授权')}
                  {' · '}
                  {interfaceCopy(
                    grant.execution.approvalMode === 'always_ask' ? '逐次批准' : '遵循本机策略'
                  )}
                  {' · '}
                  {interfaceCopy(grant.execution.respond ? '允许此设备响应' : '仅本机')}
                </span>
              )}
              <span>
                {grant.revoked || pair.state === 'revoked' ? (
                  <ProductStatus domain="device" value="revoked" />
                ) : Date.parse(grant.expiresAt) <= Date.now() ? (
                  <ProductStatus domain="device" value="expired" />
                ) : (
                  `${interfaceCopy('到期')} ${stamp(grant.expiresAt)}`
                )}
              </span>
              {!grant.revoked &&
                Date.parse(grant.expiresAt) > Date.now() &&
                pair.state === 'paired' && (
                  <HighImpactActionButton
                    variant="outlined"
                    disabled={busy}
                    confirm={{
                      title: interfaceCopy('撤销共享授权？'),
                      subject: [pair.label, grant.purpose].filter(Boolean).join(' · '),
                      impact: interfaceCopy('对方将无法继续访问，之前保存的副本仍会保留。'),
                      okText: interfaceCopy('撤销授权')
                    }}
                    onConfirm={() =>
                      run(async () => {
                        await command('revoke-grant', { pairingId: pair.id, grantId: grant.id });
                      })
                    }
                  >
                    {interfaceCopy('撤销授权')}
                  </HighImpactActionButton>
                )}
            </div>
          ))}
        </div>
      </Disclosure>
    </article>
  );
  const DeviceIcon = data.clientOnly ? Smartphone : Monitor;
  const showSettings =
    !showCurrentDevice ||
    data.device?.certificate ||
    data.remoteAvailable === false ||
    (listening && !data.clientOnly);
  const deviceLabel = data.device?.label || data.defaultDeviceLabel || interfaceCopy('本机设备');
  const cancel = (
    <Button className="keeco-decision-cancel" disabled={busy} onClick={close}>
      {interfaceCopy('取消')}
    </Button>
  );
  const dialogDevice =
    dialog === 'certificate'
      ? deviceLabel
      : data.pairs.find((pair) => pair.id === pairingId)?.label;
  return (
    <section className="local-peer" data-current-device={showCurrentDevice || undefined}>
      {showCurrentDevice && (
        <header className="profile-peer-current">
          <span className="profile-peer-icon" aria-hidden>
            <DeviceIcon size={30} strokeWidth={1.7} />
          </span>
          <div className="profile-peer-current-identity">
            <span>{interfaceCopy('当前设备')}</span>
            <h2>{deviceLabel}</h2>
            {!data.clientOnly && (
              <small>
                <Wifi size={16} aria-hidden data-listening={listening || undefined} />
                {interfaceCopy(
                  listening
                    ? '附近设备连接已开启'
                    : data.listener === 'off'
                      ? '附近设备连接已关闭'
                      : '附近设备连接暂不可用'
                )}
              </small>
            )}
          </div>
        </header>
      )}
      <PluginConnectionSection title={interfaceCopy('其他设备')}>
        {currentPairs.map(renderPair)}
        {data.available && showCurrentDevice && currentPairs.length > 0 ? (
          <ConnectionActionButton
            className="profile-peer-connect"
            ref={connectButton}
            icon={<Plus size={16} />}
            onClick={() => setConnecting(true)}
          >
            {interfaceCopy('连接设备')}
          </ConnectionActionButton>
        ) : data.available ? (
          <ConnectAccountRow
            prompt={!currentPairs.length}
            hint={!currentPairs.length ? interfaceCopy('还没有连接其他设备') : undefined}
            label={interfaceCopy('连接设备')}
            onConnect={() => setConnecting(true)}
            buttonRef={connectButton}
          />
        ) : (
          <PluginConnectionMessage>{interfaceCopy('本机密钥库不可用')}</PluginConnectionMessage>
        )}
      </PluginConnectionSection>
      {data.device?.certificate && data.device.certificate.state !== 'valid' && (
        <Alert
          type="warning"
          title={interfaceCopy(
            data.device.certificate.state === 'expired' ? '设备证书已到期' : '设备证书即将到期'
          )}
          action={
            <Button variant="outlined" disabled={busy} onClick={() => open('certificate')}>
              {interfaceCopy('重新签发')}
            </Button>
          }
        />
      )}
      {!query.isError && data.error && (
        <StatusNotice as="p" tone="warning" role="status">
          {interfaceCopy(
            data.error === 'peer_discovery_unavailable'
              ? '附近设备发现不可用'
              : data.error === 'peer_interface_unavailable'
                ? '网络已断开，请重新连接网络'
                : '安全连接不可用'
          )}
        </StatusNotice>
      )}
      {(query.isError || directoryFailed) && (
        <Alert
          type="warning"
          title={interfaceCopy(query.isError ? '连接状态读取失败' : '设备会话读取失败')}
          action={
            <Button
              variant="outlined"
              loading={
                (query.isError && query.isFetching) ||
                (directoryFailed && directory.isDirectoryFetching)
              }
              onClick={() => {
                if (query.isError) void query.refetch();
                if (directoryFailed) void directory.refetchDirectory();
              }}
            >
              {interfaceCopy('重试')}
            </Button>
          }
        />
      )}
      {error && !dialog && <Alert type="error" title={error} />}
      {notice && (
        <StatusNotice as="p" tone="info" role="status">
          {notice}
        </StatusNotice>
      )}
      {detail && (
        <MobilePeerDetails
          key={detail.id}
          pair={detail}
          group={
            !directory.isError
              ? directory.data?.groups.find((group) => group.deviceId === detail.peerDeviceId)
              : undefined
          }
          check={checks[detail.id]}
          disabled={busy}
          onCheck={() => void checkPair(detail.id)}
          onNetwork={canConfigureNetwork ? () => setNetworkPairId(detail.id) : undefined}
          onDisconnect={() => open('revoke', detail.id)}
          onClose={() => setDetailId(null)}
        />
      )}
      {networkPair && (
        <PeerNetworkDialog
          pair={networkPair}
          relayOnly={Boolean(data.clientOnly || data.directAvailable === false)}
          onClose={() => setNetworkPairId(undefined)}
          onChanged={() => {
            setChecks((previous) => {
              const next = { ...previous };
              delete next[networkPair.id];
              return next;
            });
            void query.refetch();
            void refreshPeerDirectories(client);
          }}
        />
      )}
      {connecting && (
        <PeerConnectDialog
          remoteAvailable={Boolean(data.remoteAvailable)}
          clientOnly={data.clientOnly}
          name={deviceLabel}
          onClose={() => {
            setConnecting(false);
            window.requestAnimationFrame(() => connectButton.current?.focus());
          }}
          onChanged={() => {
            void query.refetch();
            void refreshPeerDirectories(client);
          }}
        />
      )}
      {history.length > 0 && (
        <Disclosure className="local-peer-settings">
          <Disclosure.Summary>
            <History size={17} aria-hidden />
            {interfaceCopy('历史连接')} · {history.length}
          </Disclosure.Summary>
          {history.map(renderPair)}
        </Disclosure>
      )}
      {data.device && showSettings && (
        <Disclosure className="local-peer-settings">
          <Disclosure.Summary>
            <Settings2 size={17} aria-hidden />
            {interfaceCopy('本机连接设置')}
          </Disclosure.Summary>
          <div className="local-peer-device-details">
            {!showCurrentDevice && <strong>{data.device.label}</strong>}
            {data.device.certificate && (
              <p>
                {interfaceCopy('设备证书有效期至')}{' '}
                {new Date(data.device.certificate.expiresAt).toLocaleDateString()}
              </p>
            )}
            {data.remoteAvailable === false && <p>{interfaceCopy('仅局域网可用')}</p>}
            {listening && !data.clientOnly && (
              <>
                <StatusNotice as="p" tone="warning">
                  {interfaceCopy('暂停局域网访问，保留已有授权。')}
                </StatusNotice>
                <Button
                  variant="outlined"
                  disabled={busy}
                  onClick={() =>
                    change('configure', {
                      ...data.settings,
                      label: data.device!.label,
                      enabled: false
                    })
                  }
                >
                  {interfaceCopy('停止附近设备连接')}
                </Button>
              </>
            )}
            {data.device.certificate?.state === 'valid' && (
              <Button variant="outlined" disabled={busy} onClick={() => open('certificate')}>
                {interfaceCopy('重新签发设备证书')}
              </Button>
            )}
          </div>
        </Disclosure>
      )}
      {fileTarget && (
        <PeerContentGrant
          target={fileTarget}
          onClose={() => setFileTarget(null)}
          onShared={() => void query.refetch()}
        />
      )}
      <Modal
        classNames={pluginDialogSlots}
        title={
          <span className="connection-flow-title">
            {interfaceCopy(
              dialog === 'grant'
                ? '共享本机内容'
                : dialog === 'certificate'
                  ? '重新签发设备证书'
                  : '断开设备'
            )}
          </span>
        }
        open={dialog !== null}
        overlaySize="compact"
        footer={null}
        onCancel={close}
      >
        <div className="local-peer-form">
          {dialogDevice && (
            <ConnectionIdentity
              kind="device"
              name={dialogDevice}
              label={interfaceCopy(dialog === 'certificate' ? '本机' : '设备')}
            />
          )}
          {error && <Alert type="error" title={error} />}
          {dialog === 'certificate' && data.device && (
            <>
              <p>{interfaceCopy('重新签发后，现有连接和授权将失效。请重新连接设备。')}</p>
              <div className="keeco-decision-actions">
                {cancel}
                <Button
                  type="primary"
                  danger
                  loading={busy}
                  onClick={() =>
                    void run(async () => {
                      await command('renew-certificate', {
                        fingerprint: data.device!.fingerprint,
                        confirmRePair: true
                      });
                      setDialog(null);
                      setNotice(interfaceCopy('证书已重新签发，请重新连接设备。'));
                    })
                  }
                >
                  {interfaceCopy('确认重新签发')}
                </Button>
              </div>
            </>
          )}
          {dialog === 'grant' && (
            <>
              <label>
                {interfaceCopy('授权范围')}
                <Select
                  aria-label={interfaceCopy('授权范围')}
                  value={grantAction}
                  onChange={(value) => {
                    setGrantAction(value);
                    if (value === 'session.access') {
                      setSyncKind('session');
                      setSyncResources([]);
                    }
                    if (value === 'resource.handoff') {
                      setSyncKind('document');
                      setSyncResources([]);
                    }
                  }}
                  options={[
                    { value: 'agent-groups.read', label: interfaceCopy('读取本机智能体群目录') },
                    { value: 'device.status.read', label: interfaceCopy('查看设备状态') },
                    { value: 'task.execute', label: interfaceCopy('任务执行') },
                    { value: 'resource.sync', label: interfaceCopy('内容同步') },
                    { value: 'session.access', label: interfaceCopy('会话访问') },
                    { value: 'resource.handoff', label: interfaceCopy('转移内容') }
                  ].filter(({ value }) => canGrant(value))}
                />
              </label>
              {grantAction === 'session.access' && (
                <label>
                  {interfaceCopy('会话权限')}
                  <Select
                    mode="multiple"
                    aria-label={interfaceCopy('会话权限')}
                    value={sessionActions}
                    onChange={(value) =>
                      setSessionActions([
                        ...new Set([
                          'read' as const,
                          ...value.filter(
                            (action) =>
                              action !== 'attachment.submit' || value.includes('input.submit')
                          )
                        ])
                      ])
                    }
                    options={[
                      { value: 'read', label: interfaceCopy('读取'), disabled: true },
                      { value: 'input.submit', label: interfaceCopy('继续对话') },
                      {
                        value: 'attachment.submit',
                        label: interfaceCopy('发送附件'),
                        disabled: !sessionActions.includes('input.submit')
                      },
                      { value: 'control.stop', label: interfaceCopy('停止运行') },
                      { value: 'approval.respond', label: interfaceCopy('响应审批') }
                    ].filter(
                      ({ value }) =>
                        !data.sessionGrantActions ||
                        data.sessionGrantActions.some((action) => action === value)
                    )}
                  />
                </label>
              )}
              {['resource.sync', 'resource.handoff', 'session.access'].includes(grantAction) && (
                <>
                  <p>
                    {interfaceCopy(
                      grantAction === 'session.access'
                        ? '授权仅限所选会话。附件和其他资源需单独授权。'
                        : grantAction === 'resource.handoff'
                          ? '转移后只能在另一台设备上修改内容。撤销授权不会自动转回本机。'
                          : ['document', 'artifact', 'memory'].includes(syncKind)
                            ? '允许智能体读取所选内容及正文。'
                            : '只共享名称等基本信息，不包含正文和附件。'
                    )}
                  </p>
                  <label>
                    {interfaceCopy('内容类型')}
                    <Select
                      aria-label={interfaceCopy('内容类型')}
                      value={syncKind}
                      disabled={grantAction === 'session.access'}
                      onChange={(value) => {
                        setSyncKind(value);
                        setSyncResources([]);
                        setSyncImport(false);
                      }}
                      options={[
                        { value: 'session', label: interfaceCopy('会话') },
                        { value: 'artifact', label: interfaceCopy('生成的文件') },
                        ...(grantAction === 'resource.handoff'
                          ? []
                          : [{ value: 'model-config' as const, label: interfaceCopy('模型配置') }]),
                        { value: 'document', label: interfaceCopy('文档') },
                        { value: 'memory', label: interfaceCopy('记忆') }
                      ]}
                    />
                  </label>
                  <label>
                    {interfaceCopy('允许的内容')}
                    <Select
                      mode="multiple"
                      aria-label={interfaceCopy('允许的内容')}
                      value={syncResources}
                      onChange={(value) => setSyncResources(value.slice(0, 32))}
                      loading={syncCatalog.isLoading || syncCatalog.isFetchingNextPage}
                      onPopupScroll={(event) => {
                        const node = event.currentTarget;
                        if (
                          node.scrollHeight - node.scrollTop - node.clientHeight < 80 &&
                          syncCatalog.hasNextPage &&
                          !syncCatalog.isFetchingNextPage
                        )
                          void syncCatalog.fetchNextPage();
                      }}
                      options={(
                        syncCatalog.data?.pages.flatMap((page) => page.resources) ?? []
                      ).map((resource) => ({
                        value: resource.id,
                        label: resource.name
                      }))}
                    />
                  </label>
                  {grantAction === 'resource.sync' &&
                    ['document', 'artifact', 'memory', 'session'].includes(syncKind) && (
                      <Checkbox
                        checked={syncImport}
                        onChange={(event) => setSyncImport(event.target.checked)}
                      >
                        {interfaceCopy('允许保存独立副本（撤销授权后仍保留）')}
                      </Checkbox>
                    )}
                  {syncCatalog.isError && (
                    <Alert type="error" message={interfaceCopy('内容读取失败')} />
                  )}
                </>
              )}
              {grantAction === 'task.execute' && (
                <>
                  <p>{interfaceCopy('文件需单独授权。任务使用本机模型额度，费用按用量计算。')}</p>
                  <label>
                    {interfaceCopy('允许的工具')}
                    <Select
                      mode="multiple"
                      aria-label={interfaceCopy('允许的工具')}
                      value={taskTools}
                      loading={taskCapabilities.isLoading}
                      onChange={(value) => setTaskTools(value.slice(0, 32))}
                      options={[
                        ...new Map(
                          (taskCapabilities.data?.capabilities ?? [])
                            .filter(
                              (c) =>
                                c.registered &&
                                !['session.delegate', 'session.delegation.respond'].includes(
                                  c.capability
                                )
                            )
                            .map((c) => [c.capability, { value: c.capability, label: c.title }])
                        ).values()
                      ]}
                    />
                  </label>
                  {taskCapabilities.isError && (
                    <Alert type="error" message={interfaceCopy('可用工具读取失败')} />
                  )}
                  <label>
                    {interfaceCopy('工具审批')}
                    <Select
                      aria-label={interfaceCopy('工具审批')}
                      value={taskApproval}
                      onChange={setTaskApproval}
                      options={[
                        { value: 'on_demand', label: interfaceCopy('遵循本机策略') },
                        { value: 'always_ask', label: interfaceCopy('逐次批准') }
                      ]}
                    />
                  </label>
                  <label>
                    {interfaceCopy('审批响应方')}
                    <Select
                      aria-label={interfaceCopy('审批响应方')}
                      value={taskRespond ? 'peer' : 'local'}
                      onChange={(v) => setTaskRespond(v === 'peer')}
                      options={[
                        { value: 'local', label: interfaceCopy('仅本机') },
                        { value: 'peer', label: interfaceCopy('允许此设备响应') }
                      ]}
                    />
                  </label>
                  {taskRespond && <p>{interfaceCopy('此设备只能审批已授权任务中的操作。')}</p>}
                  <label>
                    {interfaceCopy('每任务调用上限')}
                    <InputNumber
                      aria-label={interfaceCopy('每任务调用上限')}
                      min={1}
                      max={100}
                      value={taskCalls}
                      onChange={(v) => setTaskCalls(Number(v) || 1)}
                    />
                  </label>
                  <label>
                    {interfaceCopy('每任务时限（秒）')}
                    <InputNumber
                      aria-label={interfaceCopy('每任务时限（秒）')}
                      min={2}
                      max={3600}
                      value={taskSeconds}
                      onChange={(v) => setTaskSeconds(Number(v) || 2)}
                    />
                  </label>
                  <label>
                    {interfaceCopy('预算预留（分）')}
                    <InputNumber
                      aria-label={interfaceCopy('预算预留（分）')}
                      min={1}
                      max={100000}
                      value={taskBudget}
                      onChange={(v) => setTaskBudget(Number(v) || 1)}
                    />
                  </label>
                </>
              )}
              <label>
                {interfaceCopy('有效期')}
                <Select
                  aria-label={interfaceCopy('有效期')}
                  value={ttl}
                  onChange={setTtl}
                  options={[
                    { value: 900, label: interfaceCopy('15 分钟') },
                    { value: 3600, label: interfaceCopy('1 小时') },
                    { value: 86400, label: interfaceCopy('24 小时') }
                  ]}
                />
              </label>
              <div className="keeco-decision-actions">
                {cancel}
                <Button
                  type="primary"
                  loading={busy}
                  disabled={
                    ['resource.sync', 'resource.handoff', 'session.access'].includes(grantAction) &&
                    (!syncResources.length || syncCatalog.isError)
                  }
                  onClick={() =>
                    void run(async () => {
                      if (grantAction === 'resource.handoff' && syncKind === 'model-config') return;
                      await command('grant', {
                        pairingId,
                        resourceId: data.device!.deviceId,
                        action: grantAction,
                        purpose:
                          grantAction === 'session.access'
                            ? '会话访问'
                            : grantAction === 'resource.handoff'
                              ? '转移内容'
                              : grantAction === 'resource.sync'
                                ? '内容同步'
                                : grantAction === 'task.execute'
                                  ? '任务执行'
                                  : grantAction === 'agent-groups.read'
                                    ? '读取本机智能体群目录'
                                    : '设备状态',
                        ...(grantAction === 'session.access'
                          ? { session: { sessionIds: syncResources, actions: sessionActions } }
                          : {}),
                        ...(grantAction === 'resource.handoff'
                          ? { handoff: { resourceKind: syncKind, resourceIds: syncResources } }
                          : {}),
                        ...(grantAction === 'resource.sync'
                          ? {
                              sync: {
                                resourceKind: syncKind,
                                resourceIds: syncResources,
                                includeContent: [
                                  'document',
                                  'artifact',
                                  'memory',
                                  'session'
                                ].includes(syncKind),
                                allowImport:
                                  syncImport &&
                                  ['document', 'artifact', 'memory', 'session'].includes(syncKind),
                                retentionSeconds: ttl
                              }
                            }
                          : {}),
                        ...(grantAction === 'task.execute'
                          ? {
                              execution: {
                                maxCalls: taskCalls,
                                runDeadlineMs: taskSeconds * 1000,
                                budgetCents: taskBudget,
                                ...(taskTools.length ? { capabilities: taskTools } : {}),
                                ...(taskRespond ? { respond: true } : {}),
                                ...(taskApproval === 'always_ask'
                                  ? { approvalMode: taskApproval }
                                  : {})
                              }
                            }
                          : {}),
                        ttlSeconds: ttl
                      });
                      setDialog(null);
                    })
                  }
                >
                  {interfaceCopy('确认授权')}
                </Button>
              </div>
            </>
          )}
          {dialog === 'revoke' && (
            <>
              <p>
                {interfaceCopy(
                  data.clientOnly
                    ? '断开后将停止访问这台设备的共享资源。'
                    : '停止此设备访问本机已授权资源。'
                )}
              </p>
              <div className="keeco-decision-actions">
                {cancel}
                <Button
                  type="primary"
                  danger
                  loading={busy}
                  onClick={() =>
                    void run(async () => {
                      await command('revoke', { pairingId });
                      setDetailId(null);
                      setDialog(null);
                    })
                  }
                >
                  {interfaceCopy('确认撤销')}
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </section>
  );
}
