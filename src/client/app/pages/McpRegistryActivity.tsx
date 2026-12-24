import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { type ReactNode, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ChevronRight,
  ChevronDown,
  History,
  Info,
  RefreshCw
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import type {
  LocalMcpInventory,
  McpClientCall,
  McpConfiguredPeer,
  McpClientInstallations,
  McpFramework,
  McpOutboundCall
} from '@keeco/contracts';
import { App, Button, Disclosure, ListItemButton, Tag } from '@keeco/components/basic';
import { mcpFrameworkNames, mcpFrameworks } from '@keeco/contracts';
import { McpFrameworkIcon } from './McpFrameworkPicker';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

const callStatus: Record<string, [string, string]> = {
  succeeded: ['成功', 'success'],
  failed: ['失败', 'error'],
  'tool-error': ['工具错误', 'error'],
  started: ['已接收', 'processing'],
  denied: ['拒绝', 'warning'],
  refused: ['拒绝', 'warning'],
  sent: ['已发送', 'processing'],
  intended: ['待发送', 'default'],
  'input-required': ['等待输入', 'warning'],
  unknown: ['未知', 'default']
};

type RegistryCall =
  { direction: 'in'; call: McpClientCall } | { direction: 'out'; call: McpOutboundCall };

function CallDetails({ item }: { item: RegistryCall }) {
  const facts: [string, ReactNode][] = [];
  if (item.direction === 'in') {
    const call = item.call;
    facts.push(
      ['经令牌验证的客户端', call.client],
      ['客户端自报', call.reportedClient],
      ['网络来源', call.peer],
      ['记忆范围', call.scope],
      ['服务标识', call.server],
      ['客户端授权', call.clientId],
      ['调用', call.id],
      ['该授权最近握手', call.lastHandshake && new Date(call.lastHandshake).toLocaleString()]
    );
  } else {
    const call = item.call;
    facts.push(
      ['来源', call.callerSource],
      ['智能体', call.agentId],
      ['服务连接', call.connectionId],
      ['任务', call.runId],
      ['调用', call.callId],
      [
        '会话',
        call.sessionId && (
          <Link to={'/session/' + encodeURIComponent(call.sessionId)}>{call.sessionId}</Link>
        )
      ]
    );
  }
  facts.push([
    '调用时间',
    <time dateTime={item.call.at}>{new Date(item.call.at).toLocaleString()}</time>
  ]);
  return (
    <div className="mcp-call-details">
      <strong>{copy('来源详情')}</strong>
      <dl>
        {facts
          .filter(([, value]) => Boolean(value))
          .map(([label, value]) => (
            <div key={label}>
              <dt>{copy(label)}</dt>
              <dd>{value}</dd>
            </div>
          ))}
      </dl>
    </div>
  );
}

function FrameworkCard({
  framework,
  term,
  installed,
  pluginClients,
  visible,
  selected,
  select
}: {
  framework: McpFramework;
  term: string;
  installed: boolean | undefined;
  pluginClients?: string[] | undefined;
  visible: boolean;
  selected: boolean;
  select(client: McpFramework | null): void;
}) {
  const name = mcpFrameworkNames[framework];
  const { message } = App.useApp();
  const scan = useMutation({
    onSuccess: () => {
      void message.success(copy('客户端检测完成'));
    },
    gcTime: 0,
    retry: false,
    mutationFn: () =>
      apiCommand<{ peers: McpConfiguredPeer[]; found: boolean }>(
        '/api/v1/standard-plugins/mcp-registry/framework',
        { framework, consent: true }
      )
  });
  const nameMatches = name.toLocaleLowerCase().includes(term);
  const peers =
    scan.data?.peers
      .filter((peer) => !pluginClients?.includes(peer.name))
      .filter(
        (peer) =>
          nameMatches ||
          [peer.name, peer.transport, peer.origin].join(' ').toLocaleLowerCase().includes(term)
      ) ?? [];
  if (!visible || (!nameMatches && !peers.length)) return null;
  const hasResult = scan.isSuccess || scan.isError;
  const peerMatch = !!term && !nameMatches && peers.length > 0;
  const expanded = hasResult && (selected || peerMatch);
  const action = scan.isPending
    ? copy('检测中…')
    : hasResult
      ? copy('查看检测结果')
      : copy('授权并检测');
  const resultId = 'mcp-result-' + framework;

  return (
    <section role="region" className="mcp-framework-card" aria-label={name}>
      <ListItemButton
        variant="card"
        className="mcp-client-tile"
        aria-label={name + ' · ' + action}
        aria-describedby="mcp-scan-permission"
        aria-expanded={hasResult ? expanded : undefined}
        aria-controls={expanded ? resultId : undefined}
        disabled={scan.isPending}
        onClick={() => {
          select(selected && hasResult ? null : framework);
          if (!hasResult) scan.mutate();
        }}
      >
        <span className="mcp-client-mark">
          <McpFrameworkIcon framework={framework} />
        </span>
        <span className="mcp-client-label">
          <strong>{name}</strong>
          <small>
            {installed === false && <>{copy('未检测到安装')} · </>}
            {action}
          </small>
        </span>
        <ChevronRight className="mcp-client-chevron" size={14} aria-hidden />
      </ListItemButton>
      {expanded && (
        <div id={resultId} className="mcp-client-result">
          <div className="mcp-result-heading">
            <strong>{copy('{{name}} 检测结果', { name })}</strong>
            <Button
              variant="outlined"
              size="small"
              icon={<RefreshCw size={14} aria-hidden />}
              onClick={() => {
                select(framework);
                scan.mutate();
              }}
            >
              {copy('重新检测')}
            </Button>
          </div>
          {scan.isError ? (
            <StatusNotice as="p" tone="warning" role="alert">
              {copy('无法读取，请检查客户端配置后重试。')}
            </StatusNotice>
          ) : peers.length ? (
            <ul aria-label={copy('已配置的连接')}>
              {peers.map((peer) => (
                <li key={peer.name}>
                  <strong>{peer.name}</strong>
                  <code>{peer.transport}</code>
                  <span>
                    {peer.origin ?? (peer.transport === 'stdio' ? copy('本机程序') : '—')}
                  </span>
                  <small>{copy(peer.enabled ? '已配置' : '已停用')}</small>
                </li>
              ))}
            </ul>
          ) : (
            <StatusNotice as="p" tone={scan.data?.found ? 'info' : 'neutral'} role="status">
              {copy(scan.data?.found ? '配置中没有 MCP 连接' : '未找到该框架的用户配置')}
            </StatusNotice>
          )}
          {scan.isSuccess && !!peers.length && (
            <Link to="/market/mcp">{copy('转到注册中心导入 MCP JSON')}</Link>
          )}
        </div>
      )}
    </section>
  );
}

export function McpFrameworkDiscovery({
  active,
  search,
  ownerKey,
  pluginClientNames
}: {
  active: boolean;
  search: string;
  ownerKey: string;
  pluginClientNames?: LocalMcpInventory['pluginClientNames'];
}) {
  const term = search.trim().toLocaleLowerCase();
  const [showAll, setShowAll] = useState(false);
  const [selected, select] = useState<McpFramework | null>(null);
  const inventory = useQuery({
    enabled: active,
    queryKey: ['mcp-client-installations', ownerKey],
    queryFn: ({ signal }) =>
      apiGet<{ installations: McpClientInstallations }>(
        '/api/v1/standard-plugins/mcp-registry/client-installations',
        { signal }
      ),
    retry: false,
    gcTime: 0
  });
  if (!active && inventory.isPending) return null;
  const installed = inventory.data?.installations;
  const installedCount = mcpFrameworks.filter((client) => installed?.[client]).length;
  const otherCount = mcpFrameworks.length - installedCount;
  const onlyInstalled = !!installed && !term && !showAll;
  const visible = (client: McpFramework) => !onlyInstalled || !!installed?.[client];
  const byInstallation = (a: McpFramework, b: McpFramework) =>
    Number(!!installed?.[b]) - Number(!!installed?.[a]);
  const permission = copy('仅在授权后读取所选客户端的 MCP 连接、传输方式和网络来源。');
  return (
    <section className="mcp-framework-discovery">
      <header className="mcp-discovery-title">
        <h2>{copy('本机客户端')}</h2>
        {installed && (
          <span className="mcp-installed-count">
            {copy('已安装 {{count}} 个', { count: installedCount })}
          </span>
        )}
        <span className="mcp-scan-help" tabIndex={0} aria-label={permission}>
          <Info size={14} aria-hidden />
          <span role="tooltip" id="mcp-scan-permission">
            {permission}
          </span>
        </span>
        <div className="mcp-client-controls">
          {installed && otherCount > 0 && !term && (
            <Button
              size="small"
              className="mcp-client-filter"
              aria-expanded={showAll}
              aria-controls="mcp-framework-cards"
              aria-label={
                showAll
                  ? copy('收起其他客户端')
                  : copy('显示其他 {{count}} 个客户端', { count: otherCount })
              }
              onClick={() => setShowAll(!showAll)}
            >
              {copy(showAll ? '仅看已安装' : '显示全部')}
              <ChevronDown size={13} aria-hidden />
            </Button>
          )}
          <Button
            size="small"
            title={copy('重新检测安装')}
            aria-label={copy('重新检测安装')}
            disabled={inventory.isPending}
            loading={inventory.isRefetching}
            icon={<RefreshCw size={15} aria-hidden />}
            onClick={() => void inventory.refetch()}
          />
        </div>
      </header>
      {inventory.isError && (
        <StatusNotice as="p" tone="error" className="mcp-install-message" role="alert">
          {copy('安装检测失败，可重新检测安装。')}
        </StatusNotice>
      )}
      {inventory.isPending ? (
        <ContentState busy title={copy('正在检测本机客户端…')} className="mcp-install-message" />
      ) : (
        <div id="mcp-framework-cards">
          <div className="mcp-framework-grid">
            {[...mcpFrameworks].sort(byInstallation).map((framework) => (
              <FrameworkCard
                key={framework}
                framework={framework}
                pluginClients={pluginClientNames?.[framework]}
                term={term}
                installed={installed?.[framework]}
                visible={visible(framework)}
                selected={selected === framework}
                select={select}
              />
            ))}
            <StatusNotice
              as="p"
              tone={onlyInstalled && !installedCount ? 'info' : 'neutral'}
              className="mcp-framework-no-match"
              role="status"
            >
              {copy(
                onlyInstalled && !installedCount ? '本机未检测到已安装的客户端' : '没有匹配的结果'
              )}
            </StatusNotice>
          </div>
        </div>
      )}
    </section>
  );
}

export function McpRecentCalls({
  direction,
  search,
  local,
  outbound,
  serverNames,
  refresh,
  refreshing
}: {
  search: string;
  direction: string | null;
  local: LocalMcpInventory | undefined;
  outbound: McpOutboundCall[];
  serverNames: Map<string, string>;
  refresh(): void;
  refreshing: boolean;
}) {
  const calls: RegistryCall[] = [
    ...(local?.calls ?? []).map((call) => ({ direction: 'in' as const, call })),
    ...outbound.map((call) => ({ direction: 'out' as const, call }))
  ].sort((a, b) => Date.parse(b.call.at) - Date.parse(a.call.at));
  const term = search.trim().toLocaleLowerCase();
  const visibleCalls = calls.filter((item) => {
    if (direction && direction !== item.direction) return false;
    const state = item.direction === 'in' ? item.call.outcome : item.call.state;
    return [
      ...Object.values(item.call),
      copy(item.direction === 'in' ? '入站' : '出站'),
      serverNames.get(item.direction === 'in' ? item.call.server : item.call.connectionId),
      Object.hasOwn(callStatus, state) && copy(callStatus[state][0])
    ]
      .join(' ')
      .toLocaleLowerCase()
      .includes(term);
  });
  return (
    <section aria-label={copy('最近调用来源')} className="mcp-recent-calls">
      <div className="mcp-activity-body">
        <div className="mcp-log-tools">
          <div className="mcp-log-totals">
            {local && (
              <span>
                <ArrowDownLeft size={15} aria-hidden />
                {copy('入站')}
                <strong>{local.calls.length}</strong>
              </span>
            )}
            <span>
              <ArrowUpRight size={15} aria-hidden />
              {copy('出站')}
              <strong>{outbound.length}</strong>
            </span>
          </div>
          <Button
            size="small"
            loading={refreshing}
            icon={<RefreshCw size={14} aria-hidden />}
            onClick={refresh}
          >
            {copy('刷新')}
          </Button>
        </div>
        {calls.length === 0 && (
          <div className="mcp-log-empty">
            <span className="mcp-history-mark">
              <History aria-hidden size={20} />
            </span>
            <div>
              <strong>{copy('尚无调用记录')}</strong>
              <p>{copy('经过 KeeCo 的 MCP 工具调用会显示在这里。')}</p>
            </div>
          </div>
        )}
        {calls.length > 0 && !visibleCalls.length && (
          <StatusNotice as="p" tone="neutral" role="status" className="mcp-empty-note">
            {copy('没有匹配的结果')}
          </StatusNotice>
        )}
        {!!visibleCalls.length && (
          <div className="mcp-log-columns" aria-hidden="true">
            <span>{copy('调用工具')}</span>
            <span>{copy('客户端 → 服务')}</span>
            <span>{copy('结果')}</span>
            <span>{copy('时间')}</span>
          </div>
        )}
        <ul className="mcp-log">
          {visibleCalls.map((item) => {
            const incoming = item.direction === 'in' ? item.call : null;
            const target = item.direction === 'in' ? item.call.server : item.call.connectionId;
            const state = item.direction === 'in' ? item.call.outcome : item.call.state;
            const status = Object.hasOwn(callStatus, state) ? callStatus[state] : undefined;
            const Direction = incoming ? ArrowDownLeft : ArrowUpRight;
            return (
              <li key={item.direction + item.call.id}>
                <Disclosure>
                  <Disclosure.Summary>
                    <span className="mcp-log-heading">
                      <span className="mcp-log-tool">
                        <span className="mcp-call-direction" data-direction={item.direction}>
                          <Direction size={14} aria-hidden />
                          {copy(incoming ? '入站' : '出站')}
                        </span>
                        <strong>{item.call.tool ?? copy('未记录工具名')}</strong>
                      </span>
                      <span className="mcp-log-route">
                        {incoming?.client ?? 'KeeCo'} → {serverNames.get(target) ?? target}
                      </span>
                      <Tag variant="filled" color={status?.[1]}>
                        {status ? copy(status[0]) : state}
                      </Tag>
                      <time dateTime={item.call.at}>{new Date(item.call.at).toLocaleString()}</time>
                    </span>
                  </Disclosure.Summary>
                  <CallDetails item={item} />
                </Disclosure>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
