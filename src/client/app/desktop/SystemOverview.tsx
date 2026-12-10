import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useQuery } from '@tanstack/react-query';
import { apiGet } from '@keeco/shared/api';
import { useHostStatus } from '@keeco/shared/host/useHostStatus';
import { useLocalRuntimeStatus } from '../../shared/host/localRuntimeStatus';
import { useConnections } from '@keeco/plugins/connections/client/host/connectionsStatus';
import { useSyncStatusView, type SyncStatusIdentity } from '../../shared/host/syncStatus';
import './SystemOverview.css';

export function SystemOverview({
  signedIn,
  identity
}: {
  signedIn: boolean;
  /** The authenticated actor; without both ids the sync view stays off. */
  identity?: SyncStatusIdentity;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // Unified Sessions use HTTP/SSE. The retired collaboration socket is not
  // evidence of their availability and must not be opened by the desktop.
  const readiness = useQuery({
    queryKey: ['system-readiness'],
    queryFn: ({ signal }) => apiGet<{ ready: boolean }>('/health/ready', { signal }),
    enabled: signedIn,
    retry: false,
    refetchInterval: 30_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always'
  });
  const state = !signedIn
    ? { label: interfaceCopy('未登录'), tone: 'offline' }
    : readiness.isPending
      ? { label: interfaceCopy('检查中'), tone: 'pending' }
      : readiness.isError || readiness.data?.ready !== true
        ? { label: interfaceCopy('服务暂不可用'), tone: 'warning' }
        : { label: interfaceCopy('服务可用'), tone: 'ready' };
  const host = useHostStatus();
  // Cross-entry sync queue facts, read from the frozen status view. This is a
  // display of server-owned durable state, never a local guess: a refused or
  // drifted response renders nothing instead of an invented number.
  const sync = useSyncStatusView(identity ?? {}, signedIn);
  // Server-owned local capability projection. A cloud node answers 404 and
  // renders nothing; an unavailable/locked domain is named with its reason
  // instead of being hidden or upgraded.
  const runtime = useLocalRuntimeStatus(signedIn);
  // Paired-source facts from the identity authority. A cloud node that has no
  // connection surface answers 404 and this renders nothing; a failed source
  // is named here only as its own scope (never a global sign-out).
  const connections = useConnections(signedIn, identity);
  return (
    <section
      className="system-overview"
      aria-label={interfaceCopy('系统概览')}
      title={interfaceCopy('服务、同步与本地能力状态')}
    >
      <span className="system-overview-label">{interfaceCopy('系统概览')}</span>
      <StatusNotice
        as="span"
        tone="info"
        className="system-overview-status"
        data-tone={state.tone}
        role="status"
        aria-label={interfaceCopy('服务状态：{{v0}}', { v0: state.label })}
      >
        <i aria-hidden="true" />
        {state.label}
      </StatusNotice>
      {host !== null ? (
        <StatusNotice
          as="span"
          tone="info"
          className="system-overview-host"
          data-tone={host.tone}
          role="status"
          aria-label={interfaceCopy('本机状态：{{v0}}', { v0: host.label })}
          title={host.title}
        >
          <i aria-hidden="true" />
          {host.label}
        </StatusNotice>
      ) : null}
      {sync.data !== undefined ? (
        <StatusNotice
          as="span"
          tone="info"
          className="system-overview-sync"
          data-tone={sync.data.summary.tone}
          role="status"
          aria-label={interfaceCopy('同步状态：{{v0}}', { v0: sync.data.summary.label })}
          title={[
            sync.data.summary.detail,
            ...sync.data.detailLines.map((line) => line.detail)
          ].join('\n')}
        >
          <i aria-hidden="true" />
          {sync.data.summary.label}
        </StatusNotice>
      ) : null}
      {connections.data !== undefined ? (
        <StatusNotice
          as="span"
          tone="info"
          className="system-overview-connections"
          data-tone={connections.data.summary.tone}
          role="status"
          aria-label={interfaceCopy('连接来源：{{v0}}', { v0: connections.data.summary.label })}
          title={
            connections.data.failureBanner === null
              ? connections.data.summary.detail
              : `${connections.data.failureBanner.label} · ${connections.data.failureBanner.detail}`
          }
        >
          <i aria-hidden="true" />
          {connections.data.summary.label}
        </StatusNotice>
      ) : null}
      {runtime.data !== undefined ? (
        <StatusNotice
          as="span"
          tone="info"
          className="system-overview-runtime"
          data-tone={runtime.data.summary.tone}
          role="status"
          aria-label={interfaceCopy('本地能力：{{v0}}', { v0: runtime.data.summary.label })}
          title={runtime.data.summary.detail}
        >
          <i aria-hidden="true" />
          {runtime.data.summary.label}
        </StatusNotice>
      ) : null}
    </section>
  );
}
