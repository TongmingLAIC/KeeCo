import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { RefreshCw } from 'lucide-react';
import { SidebarIconButton, SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Button } from '@keeco/components/basic';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { RemoteSessionList, type DirectoryHost } from './RemoteSessionList';
import { usePeerSessionDirectory } from './usePeerSessionDirectory';
import './RemoteSessionNavigation.css';
import { peerSessionStatus } from './peerSessionPresentation';

export { RemoteSessionList };

export function RemoteSessionNavigation({
  host,
  refresh,
  deviceId,
  showDirectoryError = true,
  beforeNavigate
}: {
  host: DirectoryHost;
  deviceId: string;
  refresh: number;
  showDirectoryError?: boolean;
  beforeNavigate?: () => boolean;
}) {
  const query = usePeerSessionDirectory(refresh, deviceId, true);
  if (!query.enabled) return null;
  return (
    <div className="remote-session-navigation">
      {showDirectoryError && query.isError && (
        <LoadFailure
          title={interfaceCopy('设备会话读取失败')}
          onRetry={query.refetchDirectory}
          isFetching={query.isDirectoryFetching}
        />
      )}
      {query.isPending && (
        <ContentState
          busy
          title={interfaceCopy('正在读取会话…')}
          className="remote-session-status"
        />
      )}
      {query.data &&
        !query.isPending &&
        !query.isError &&
        !query.data.groups.some((group) => group.deviceId === deviceId) && (
          <StatusNotice as="div" tone="warning" className="remote-session-recovery" role="status">
            <span>{interfaceCopy('此设备已不在连接列表中')}</span>
            <SidebarLink
              kind="shortcut"
              to="/profile/devices"
              onClick={(event) => {
                if (beforeNavigate?.() === false) event.preventDefault();
              }}
            >
              {interfaceCopy('检查设备')}
            </SidebarLink>
          </StatusNotice>
        )}
      {query.data?.groups
        .filter((group) => group.deviceId === deviceId)
        .map((group) => (
          <section
            key={group.deviceId}
            aria-label={interfaceCopy('{{name}}的会话', { name: group.label })}
          >
            {!query.isError &&
              (group.state !== 'available' ||
                group.sessionsState === 'partial' ||
                group.sessionsState === 'unavailable') && (
                <StatusNotice
                  as="div"
                  tone={
                    group.state === 'available' && group.sessionsState === 'unavailable'
                      ? 'error'
                      : 'warning'
                  }
                  className="remote-session-recovery"
                  role="status"
                >
                  <span>{interfaceCopy(peerSessionStatus(group)!)}</span>
                  <div className="remote-session-actions">
                    <SidebarIconButton
                      aria-label={interfaceCopy(
                        query.refreshingDevices.has(group.deviceId) ? '正在刷新…' : '刷新'
                      )}
                      title={interfaceCopy('刷新')}
                      disabled={query.refreshingDevices.has(group.deviceId)}
                      loading={query.refreshingDevices.has(group.deviceId)}
                      onClick={() => void query.refreshDevice(group.deviceId)}
                      icon={<RefreshCw size={14} aria-hidden />}
                    />
                    <SidebarLink
                      kind="shortcut"
                      to="/profile/devices"
                      onClick={(event) => {
                        if (beforeNavigate?.() === false) event.preventDefault();
                      }}
                    >
                      {interfaceCopy('设备管理')}
                    </SidebarLink>
                  </div>
                </StatusNotice>
              )}
            {group.state === 'available' && (
              <RemoteSessionList host={host} group={group} beforeNavigate={beforeNavigate} />
            )}
            {!query.isError &&
              group.state === 'available' &&
              !group.sessions.length &&
              !group.projects?.length &&
              group.sessionsState !== 'partial' &&
              group.sessionsState !== 'unavailable' && (
                <StatusNotice as="p" tone="neutral" className="remote-session-status">
                  {interfaceCopy(peerSessionStatus(group)!)}
                </StatusNotice>
              )}
          </section>
        ))}
      {query.hasOlder && (
        <Button variant="text" loading={query.loadingOlder} onClick={query.loadOlder}>
          {interfaceCopy(query.olderFailed ? '重新读取较早的会话' : '更多会话')}
        </Button>
      )}
    </div>
  );
}
