import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { useLocation } from 'react-router-dom';
import { RefreshCw } from 'lucide-react';
import { SidebarIconButton, SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { interfaceCopy } from '../../shared/interfaceCopy';
import { remoteSessionLink } from './SessionAccess';
import { useRemoteSessionGroups } from './useRemoteSessionGroups';
import './RemoteSessionNavigation.css';
import {
  peerSessionStatus,
  peerSessionPermission
} from '@keeco/plugins/connections/client/peerSessionPresentation';

export function RemoteSessionNavigation({
  refresh,
  deviceId,
  showDirectoryError = true,
  beforeNavigate
}: {
  deviceId: string;
  refresh: number;
  showDirectoryError?: boolean;
  beforeNavigate?: () => boolean;
}) {
  const location = useLocation();
  const query = useRemoteSessionGroups(refresh);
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
        <StatusNotice as="p" tone="loading" role="status" className="remote-session-status">
          {interfaceCopy('正在读取会话…')}
        </StatusNotice>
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
              <ul className="sess-history-list">
                {group.sessions.map((session) => {
                  const href = remoteSessionLink({
                    pairingId: session.pairingId ?? group.pairingId,
                    grantId: session.grantId,
                    deviceId: group.deviceId,
                    sessionId: session.id
                  });
                  return (
                    <li key={`${session.id}:${session.grantId}`}>
                      <SidebarLink
                        to={href}
                        className="sess-history-entry"
                        aria-current={
                          location.pathname + location.search === href ? 'page' : undefined
                        }
                        onClick={(event) => {
                          if (beforeNavigate?.() === false) event.preventDefault();
                        }}
                      >
                        <NativeAgentBadge iconOnly source={undefined} fallback="agent" />
                        <span>{session.title || interfaceCopy('新会话')}</span>
                        <small>{interfaceCopy(peerSessionPermission(session.actions))}</small>
                      </SidebarLink>
                    </li>
                  );
                })}
              </ul>
            )}
            {!query.isError &&
              group.state === 'available' &&
              !group.sessions.length &&
              group.sessionsState !== 'partial' &&
              group.sessionsState !== 'unavailable' && (
                <StatusNotice as="p" tone="neutral" className="remote-session-status">
                  {interfaceCopy(peerSessionStatus(group)!)}
                </StatusNotice>
              )}
          </section>
        ))}
    </div>
  );
}
