import { useQuery } from '@tanstack/react-query';
import { ContentState, StatusNotice } from '@keeco/components/basic';
import { Brain, Database, MessagesSquare, Shield } from 'lucide-react';
import type { PeerGrantView, PeerResourceGrantsView } from '@keeco/contracts';
import { apiRequest } from '@keeco/shared/api/client';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { activePeerPair, type TopologyEdge } from './connectionTopology';

const actions: Record<PeerGrantView['action'], string> = {
  'device.status.read': '设备状态',
  'agent-groups.read': '读取本机智能体群目录',
  'project.files.read': '读取项目文件',
  'task.execute': '任务执行',
  'resource.sync': '资源同步',
  'resource.handoff': '资源接续',
  'session.access': '会话访问'
};
const resources = {
  session: '会话',
  artifact: '生成的文件',
  document: '文档',
  memory: '记忆',
  'model-config': '模型配置'
};
const sessionOperations = {
  read: '读取会话',
  'input.submit': '发送消息',
  'control.stop': '停止任务',
  'approval.respond': '回应审批',
  'attachment.submit': '提交附件'
};
const shareIcons = {
  会话共享: MessagesSquare,
  记忆共享: Brain,
  数据共享: Database,
  其他授权: Shield
};

export function peerGrantPresentation(grant: PeerGrantView, now: number) {
  const scope = grant.sync ?? grant.handoff;
  let group: keyof typeof shareIcons = '其他授权';
  if (grant.action === 'session.access' || scope?.resourceKind === 'session') group = '会话共享';
  else if (scope?.resourceKind === 'memory') group = '记忆共享';
  else if (scope || grant.action === 'project.files.read') group = '数据共享';
  const state = grant.revoked ? '已撤销' : Date.parse(grant.expiresAt) > now ? '已授权' : '已过期';
  return { scope, group, state, action: actions[grant.action] };
}

function GrantRows({
  grants,
  ownerSessions,
  now
}: {
  grants: PeerGrantView[];
  ownerSessions: boolean;
  now: number;
}) {
  const groups = new Map<keyof typeof shareIcons, PeerGrantView[]>();
  if (ownerSessions) groups.set('会话共享', []);
  for (const grant of grants) {
    const { group } = peerGrantPresentation(grant, now);
    const rows = groups.get(group);
    if (rows) rows.push(grant);
    else groups.set(group, [grant]);
  }
  if (!groups.size) return <p>{copy('暂无授权资源')}</p>;
  return (
    <div className="connection-topology-grants">
      {[...groups].map(([group, rows]) => {
        const Icon = shareIcons[group];
        return (
          <section key={group} className="connection-topology-card connection-topology-grant-card">
            <h5>
              <Icon size={16} aria-hidden />
              {copy(group)}
            </h5>
            <ul className="connection-topology-grant-list">
              {ownerSessions && group === '会话共享' && (
                <li>
                  <strong>{copy('账号会话')}</strong>
                  <span className="connection-topology-link-status" data-tone="success">
                    {copy('已授权')}
                  </span>
                </li>
              )}
              {rows.map((grant) => {
                const { scope, state, action } = peerGrantPresentation(grant, now);
                return (
                  <li key={grant.id}>
                    <strong>{copy(action)}</strong>
                    <span
                      className="connection-topology-link-status"
                      data-tone={state === '已授权' ? 'success' : 'neutral'}
                    >
                      {copy(state)}
                    </span>
                    <div className="connection-topology-grant-scope">
                      {scope && (
                        <span>
                          {copy('{{v0}} · {{v1}} 项', {
                            v0: copy(resources[scope.resourceKind]),
                            v1: scope.resourceIds.length
                          })}
                        </span>
                      )}
                      {grant.session && (
                        <>
                          <span>
                            {copy('{{v0}} 个会话', { v0: grant.session.sessionIds.length })}
                          </span>
                          <span>
                            {grant.session.actions
                              .map((operation) => copy(sessionOperations[operation]))
                              .join(' · ')}
                          </span>
                        </>
                      )}
                      {grant.sync && (
                        <span>
                          {[
                            copy(grant.sync.includeContent ? '读取内容和元数据' : '仅读取元数据'),
                            ...(grant.sync.allowImport ? [copy('可导入副本')] : [])
                          ].join(' · ')}
                        </span>
                      )}
                      {grant.scope && <span>{grant.scope.pathPrefix || copy('项目根目录')}</span>}
                      {state === '已授权' && (
                        <span>
                          {copy('有效至')}{' '}
                          <time dateTime={grant.expiresAt}>
                            {new Date(grant.expiresAt).toLocaleString(interfaceLocale())}
                          </time>
                        </span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

export function PeerSharing({
  edge,
  source,
  target,
  now
}: {
  edge: Extract<TopologyEdge, { kind: 'peer' }>;
  source: string;
  target: string;
  now: number;
}) {
  const { pair } = edge;
  const active = activePeerPair(pair);
  const remote = useQuery({
    queryKey: ['peer-resource-grants', pair.id],
    queryFn: ({ signal }) =>
      apiRequest<PeerResourceGrantsView>('/api/v1/connectors/devices/lan/resource-grants', {
        method: 'POST',
        body: { pairingId: pair.id },
        signal
      }),
    enabled: active,
    retry: false,
    gcTime: 0,
    refetchInterval: (query) => (query.state.status === 'error' ? 15000 : 30000)
  });
  if (!active) return <p>{copy('连接确认后可查看两端的授权资源。')}</p>;
  return (
    <div className="connection-topology-supply">
      <section>
        <h4>{copy('{{v0}} 向 {{v1}} 提供', { v0: target, v1: source })}</h4>
        {remote.isPending ? (
          <ContentState title={copy('正在读取授权资源…')} busy />
        ) : remote.isError ? (
          <StatusNotice as="p" tone="warning">
            {copy('共享授权暂未更新，正在自动重试。')}
          </StatusNotice>
        ) : (
          <GrantRows
            grants={remote.data.grants}
            ownerSessions={remote.data.ownerSessions === true}
            now={now}
          />
        )}
      </section>
      <section>
        <h4>{copy('{{v0}} 向 {{v1}} 提供', { v0: source, v1: target })}</h4>
        <GrantRows grants={pair.grants} ownerSessions={pair.useOwnerSessions === true} now={now} />
      </section>
    </div>
  );
}
