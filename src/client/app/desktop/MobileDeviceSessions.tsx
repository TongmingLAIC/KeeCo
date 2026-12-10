import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { SidebarProjects } from '../session/ProjectNavigation';
import { SessionActivityIndicator } from '../session/SessionActivityIndicator';
import {
  CircleAlert,
  MessagesSquare,
  MonitorX,
  RefreshCw,
  ShieldAlert,
  WifiOff
} from 'lucide-react';
import { Button, ContentState } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useRemoteSessionGroups } from '../session/useRemoteSessionGroups';
import { RemoteHomeComposer } from './RemoteHomeComposer';
import { RemoteSessionList } from '../session/RemoteSessionList';
import { useSharedSessionLayout } from '../session/SessionLayout';
import { peerSessionStatus } from '@keeco/plugins/connections/client/peerSessionPresentation';

export function MobileDeviceSessions({
  deviceId,
  identity
}: {
  deviceId: string;
  identity?: string | undefined;
}) {
  const query = useRemoteSessionGroups(0, deviceId);
  const layout = useSharedSessionLayout();
  const group = query.data?.groups.find((item) => item.deviceId === deviceId);
  const message = group && peerSessionStatus(group);
  const refreshing = query.refreshingDevices.has(deviceId);
  const createPairing =
    group?.state === 'available' && group.canCreateSession
      ? (group.createPairingId ?? group.pairingId)
      : undefined;
  return (
    <>
      <div className="mobile-home-list">
        <section
          className="mobile-device-sessions"
          aria-label={group?.label ?? interfaceCopy('设备会话')}
        >
          {query.isLoading || group?.state === 'checking' ? (
            <ContentState busy title={interfaceCopy('正在读取会话…')} />
          ) : query.isError && !(group?.state === 'available' && group.sessions.length) ? (
            <ContentState
              tone="error"
              title={interfaceCopy('设备会话读取失败')}
              actions={
                <Button
                  variant="outlined"
                  icon={<RefreshCw size={16} />}
                  loading={query.isFetching}
                  onClick={() => void query.refetch()}
                >
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          ) : !group ? (
            <ContentState
              tone="warning"
              icon={<MonitorX size={32} />}
              title={interfaceCopy('此设备已不在连接列表中')}
              actions={<Link to="/profile/devices">{interfaceCopy('检查设备')}</Link>}
            />
          ) : group.state !== 'available' || group.sessionsState === 'unavailable' ? (
            <ContentState
              tone={group.sessionsState === 'unavailable' ? 'error' : 'warning'}
              icon={
                group.state === 'blocked' ? (
                  <ShieldAlert size={32} />
                ) : group.state === 'unavailable' ? (
                  <WifiOff size={32} />
                ) : (
                  <CircleAlert size={32} />
                )
              }
              title={interfaceCopy(message!)}
              actions={
                <>
                  <Button
                    variant="outlined"
                    icon={<RefreshCw size={16} />}
                    loading={refreshing}
                    onClick={() => void query.refreshDevice(deviceId)}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                  <Link to="/profile/devices">{interfaceCopy('检查设备')}</Link>
                </>
              }
            />
          ) : !group.sessions.length ? (
            <ContentState
              icon={<MessagesSquare size={32} />}
              title={interfaceCopy(
                createPairing
                  ? '还没有会话'
                  : group.sessionsState === 'empty'
                    ? '没有可访问的会话'
                    : '尚未共享会话'
              )}
              description={
                !createPairing && group.sessionsState !== 'empty'
                  ? interfaceCopy('请在「{{name}}」选择要共享的会话。', { name: group.label })
                  : undefined
              }
              actions={
                <>
                  <Button
                    variant="outlined"
                    icon={<RefreshCw size={16} />}
                    loading={refreshing}
                    onClick={() => void query.refreshDevice(deviceId)}
                  >
                    {interfaceCopy('刷新会话')}
                  </Button>
                  <Link to="/profile/devices">{interfaceCopy('管理设备')}</Link>
                </>
              }
            />
          ) : (
            <>
              {(query.isError || group.sessionsState === 'partial') && (
                <StatusNotice
                  tone="warning"
                  role="status"
                  actions={
                    <Button
                      variant="outlined"
                      loading={query.isError ? query.isDirectoryFetching : refreshing}
                      onClick={() =>
                        void (query.isError
                          ? query.refetchDirectory()
                          : query.refreshDevice(deviceId))
                      }
                    >
                      {interfaceCopy('重试')}
                    </Button>
                  }
                >
                  {interfaceCopy(query.isError ? '设备列表读取失败' : message!)}
                </StatusNotice>
              )}
              <RemoteSessionList group={group} home beforeNavigate={layout?.beforeNavigate} />
            </>
          )}
          {query.hasOlder && (
            <Button variant="outlined" loading={query.loadingOlder} onClick={query.loadOlder}>
              {interfaceCopy(query.olderFailed ? '重新读取较早的会话' : '更多会话')}
            </Button>
          )}
        </section>
      </div>
      {identity && group && createPairing && (
        <RemoteHomeComposer
          key={JSON.stringify([identity, deviceId, createPairing])}
          identity={identity}
          deviceId={deviceId}
          pairingId={createPairing}
          label={group.label}
        />
      )}
    </>
  );
}

export function MobileLocalSessions({ empty }: { empty: ReactNode }) {
  const layout = useSharedSessionLayout();
  const history = layout?.recentHistory;
  if (!layout || !history?.home) return empty;
  const { sessions, home } = history;
  const { catalog } = home;
  const groups = catalog.projects.filter((project) => project.lifecycle === 'active');
  const groupedIds = new Set(groups.map((project) => project.id));
  const other = sessions.filter(
    (session) => !session.projectId || !groupedIds.has(session.projectId)
  );
  if (!sessions.length && !groups.length && !history.error && !catalog.error) {
    if (history.loading || catalog.loading)
      return <ContentState busy title={interfaceCopy('正在读取会话…')} />;
    return empty;
  }
  return (
    <section
      className="mobile-device-sessions mobile-local-sessions"
      aria-label={interfaceCopy('本机会话')}
    >
      {groups.length > 0 && (
        <SidebarProjects
          home
          catalog={catalog}
          knownSessions={sessions}
          reload={home.reload}
          onOpen={() => {}}
          {...(layout.beforeNavigate ? { beforeNavigate: layout.beforeNavigate } : {})}
        />
      )}
      {!groups.length && catalog.error && (
        <LoadFailure
          title={interfaceCopy('项目读取失败')}
          description={catalog.error}
          onRetry={catalog.retry}
        />
      )}
      {!!other.length && (
        <div className="sess-history-group">
          {groups.length > 0 && (
            <h3 className="sess-project-subheading">
              {interfaceCopy(
                other.some((session) => session.projectId) ? '其他会话' : '未归入项目'
              )}
            </h3>
          )}
          <ul>
            {other.map((session) => (
              <li key={session.id}>
                <SidebarLink
                  className="sess-history-entry"
                  to={'/session/' + encodeURIComponent(session.id)}
                  state={{ sessionReturnTo: '/' }}
                  onClick={(event) => {
                    if (layout.beforeNavigate?.() === false) event.preventDefault();
                  }}
                >
                  <span>{session.title || interfaceCopy('新会话')}</span>
                  <SessionActivityIndicator sessionId={session.id} />
                </SidebarLink>
              </li>
            ))}
          </ul>
        </div>
      )}
      {history.error ? (
        <LoadFailure title={history.error} onRetry={home.retry} isFetching={history.loading} />
      ) : (
        home.hasMore && (
          <Button type="text" loading={history.loading} onClick={home.loadMore}>
            {interfaceCopy('显示更多会话')}
          </Button>
        )
      )}
    </section>
  );
}
