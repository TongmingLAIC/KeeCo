import type { ReactNode } from 'react';
import { Button, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useConnectionManagement } from '@keeco/shared/pluginUI/workspaceConnections';
import type { PeerConnectionsStatus } from '@keeco/contracts';
import {
  activePeerPair,
  topologyNodeKinds,
  type ConnectionTopology,
  type TopologyEdge
} from './connectionTopology';
import { TopologyNodeIcon } from './TopologyNodeIcon';
import { TopologyStatus } from './TopologyStatus';

export const networkViews = {
  overview: '网络全景',
  manage: '管理连接',
  diagnostics: '网络诊断'
} as const;

export type NetworkView = keyof typeof networkViews;

export function observationTime(time: string | undefined, language: string, date = false) {
  if (!time || !Number.isFinite(Date.parse(time))) return '—';
  return new Date(time).toLocaleString(language, {
    ...(date && { dateStyle: 'short' }),
    timeStyle: 'medium'
  });
}

interface NetworkProps extends ConnectionTopology {
  view: Exclude<NetworkView, 'overview'>;
  peer?: PeerConnectionsStatus;
  local: boolean;
  checking: boolean;
  failed: boolean;
  checkError?: string;
  inspect(edge?: TopologyEdge): void;
  check(id: string): void;
  reset(): void;
}

export function StarmapNetwork({
  view,
  peer,
  local,
  current,
  neighbors,
  checking,
  failed,
  checkError,
  check,
  inspect,
  reset
}: NetworkProps) {
  const manage = useConnectionManagement()?.manage;
  const language = useInterfaceLanguage();
  const certificate = peer?.device?.certificate;
  const devices = neighbors.flatMap(({ node, edges }) =>
    edges.flatMap((edge) =>
      edge.kind === 'peer' || edge.kind === 'enterprise' ? [{ node, edge }] : []
    )
  );
  const measurements = devices
    .filter(({ edge }) => edge.observedAt)
    .sort((a, b) => Date.parse(b.edge.observedAt!) - Date.parse(a.edge.observedAt!));
  const history = (peer?.pairs ?? []).filter(
    (pair) => !pair.revocationPending && pair.state !== 'pending' && pair.state !== 'paired'
  );
  const diagnostic = view === 'diagnostics';
  const titles = diagnostic
    ? ['检查项目', '当前值', '状态', '操作']
    : ['设备或企业', '最近活动', '方式', '开放资源', '状态', '管理'];
  const settings = (enterprise = !local) => (
    <Button type="link" onClick={() => manage?.(enterprise ? 'enterprise' : 'devices')}>
      {copy(enterprise ? '企业连接' : '设备设置')}
    </Button>
  );
  function row(id: string, cells: ReactNode[]) {
    return (
      <tr key={id}>
        {cells.map((cell, index) =>
          index === 0 ? (
            <th key={index} scope="row">
              {cell}
            </th>
          ) : (
            <td key={index}>{cell}</td>
          )
        )}
      </tr>
    );
  }
  const time = (value?: string) => observationTime(value, language, true);
  return (
    <section className="starmap-network" aria-label={copy(networkViews[view])}>
      <header>
        <div>
          <h2>{copy(networkViews[view])}</h2>
          <span>
            {current.name}
            {peer?.observedAt && '  /  ' + copy('最近检测') + ' ' + time(peer.observedAt)}
          </span>
        </div>
        <Button type="link" onClick={reset}>
          {copy('返回全景拓扑')}
        </Button>
      </header>
      {failed && (
        <StatusNotice tone="warning">{copy('连接状态暂未更新，正在自动重试。')}</StatusNotice>
      )}
      {diagnostic && checkError && <StatusNotice tone="error">{checkError}</StatusNotice>}
      {diagnostic && peer?.error && <StatusNotice tone="warning">{peer.error}</StatusNotice>}
      <div className="starmap-network-table">
        <table>
          <thead>
            <tr>
              {titles.map((title) => (
                <th key={title} scope="col">
                  {copy(title)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {diagnostic ? (
              <>
                {local &&
                  !peer?.clientOnly &&
                  row('listener', [
                    copy('设备监听'),
                    peer?.endpoint ?? peer?.settings?.address ?? '—',
                    copy(
                      !peer
                        ? '暂无数据'
                        : peer.listener === 'listening'
                          ? '监听中'
                          : peer.listener === 'off'
                            ? '已关闭'
                            : '暂不可用'
                    ),
                    settings()
                  ])}
                {local &&
                  row('certificate', [
                    copy('本机证书'),
                    time(certificate?.expiresAt),
                    copy(
                      !certificate
                        ? '暂无数据'
                        : certificate.state === 'valid'
                          ? '有效'
                          : certificate.state === 'expiring'
                            ? '即将过期'
                            : '已过期'
                    ),
                    settings()
                  ])}
                {local &&
                  row('remote', [
                    copy('跨网络连接'),
                    !peer?.remoteAvailable
                      ? '—'
                      : copy(peer.directAvailable ? '跨网直连' : '云中继'),
                    copy(!peer ? '暂无数据' : peer.remoteAvailable ? '可用' : '暂不可用'),
                    settings()
                  ])}
                {!local &&
                  row('service', [
                    current.name,
                    copy(topologyNodeKinds[current.kind]),
                    copy('当前节点'),
                    settings()
                  ])}
              </>
            ) : (
              row('current', [
                <span className="starmap-network-name" key="name">
                  <TopologyNodeIcon kind={current.kind} size={17} />
                  {current.name}
                </span>,
                time(peer?.observedAt),
                copy(local ? '当前设备' : '当前节点'),
                '—',
                copy(local ? '本机' : '服务节点'),
                settings()
              ])
            )}
            {devices.map(({ node, edge }) => {
              const name = (
                <span className="starmap-network-name" key="name">
                  <TopologyNodeIcon kind={node.kind} size={17} />
                  {node.name}
                </span>
              );
              const status = <TopologyStatus key="status" edge={edge} />;
              const details = (
                <Button key="details" type="link" onClick={() => inspect(edge)}>
                  {copy('关系详情')}
                </Button>
              );
              return row(
                edge.id,
                diagnostic
                  ? [
                      name,
                      copy(edge.medium),
                      status,
                      edge.kind === 'peer' && activePeerPair(edge.pair) ? (
                        <Button
                          key="check"
                          type="link"
                          disabled={checking}
                          onClick={() => check(edge.pair.id)}
                        >
                          {copy('检测连接')}
                        </Button>
                      ) : (
                        details
                      )
                    ]
                  : [
                      name,
                      time(edge.observedAt),
                      copy(edge.medium),
                      edge.kind === 'peer' && activePeerPair(edge.pair)
                        ? edge.pair.grants.filter(
                            (grant) => !grant.revoked && Date.parse(grant.expiresAt) > Date.now()
                          ).length
                        : '—',
                      status,
                      details
                    ]
              );
            })}
          </tbody>
        </table>
      </div>
      {!diagnostic && (
        <>
          <h3>{copy('历史连接')}</h3>
          {measurements.length || history.length ? (
            <div className="starmap-network-table">
              <table>
                <thead>
                  <tr>
                    {['最近检测', '对象', '方式', '结果'].map((title) => (
                      <th scope="col" key={title}>
                        {copy(title)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {history.map((pair) =>
                    row(pair.id, [
                      time(pair.connection?.observedAt),
                      pair.label,
                      copy('设备配对'),
                      copy(
                        pair.state === 'revoked'
                          ? '已撤销'
                          : pair.state === 'rejected'
                            ? '已拒绝'
                            : '已过期'
                      )
                    ])
                  )}
                  {measurements.map(({ node, edge }) =>
                    row(edge.id, [
                      time(edge.observedAt),
                      node.name,
                      copy(edge.medium),
                      <TopologyStatus key="status" edge={edge} />
                    ])
                  )}
                </tbody>
              </table>
            </div>
          ) : (
            <p>{copy('暂无连接记录')}</p>
          )}
        </>
      )}
    </section>
  );
}
