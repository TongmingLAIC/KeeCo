import type { PeerDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { Link, useLocation } from 'react-router-dom';
import { ContentState, LoadFailure } from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import computer from '@keeco/shared/assets/mobile/knowledge/device.svg';
import { homeDeviceParams } from '@keeco/shared/menu/homeDevice';
import './AutomationDeviceSessions.css';

const peers = optionalWorkspaceService<PeerDirectory>('peer.directory');
const usePeerSessionDirectory = peers?.usePeerSessionDirectory ?? (() => undefined);

const runStatus = { running: '运行中', queued: '排队中', waiting: '等待处理' } as const;

export function AutomationDeviceSessions() {
  useInterfaceLanguage();
  const directory = usePeerSessionDirectory();
  const { pathname, search } = useLocation();
  const parts = { title: copy('自动化') };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  const groups = directory?.enabled && directory.isSuccess ? (directory.data?.groups ?? []) : [];
  return (
    <main className="automation-devices">
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      <div className="automation-devices-scroll">
        <section>
          <h2>{copy('当前设备尚未接入自动化任务')}</h2>
          <p>{copy('在支持自动化的设备上管理任务和运行记录。')}</p>
          <Link to="/">{copy('返回首页')}</Link>
        </section>
        {peers && directory?.enabled && (
          <>
            <header>
              <h2>{copy('设备会话')}</h2>
              <Link to="/profile/devices">{copy('管理设备')}</Link>
            </header>
            {directory.isLoading ? (
              <ContentState busy title={copy('正在读取会话…')} />
            ) : directory.isError ? (
              <LoadFailure
                title={copy('设备列表读取失败')}
                onRetry={directory.refetchDirectory}
                isFetching={directory.isDirectoryFetching}
              />
            ) : !groups.length ? (
              <ContentState
                title={copy('还没有连接其他设备')}
                actions={<Link to="/profile/devices">{copy('连接设备')}</Link>}
              />
            ) : (
              groups.map((group) => {
                const available =
                  group.state === 'available' && group.sessionsState !== 'unavailable';
                const active =
                  available && (!group.sessionsState || group.sessionsState === 'ready')
                    ? group.sessions.filter((row) => row.liveRun && row.actions.includes('read'))
                    : [];
                return (
                  <section className="automation-device" key={group.deviceId}>
                    <Link
                      to={
                        available
                          ? '/?' + homeDeviceParams('', group.deviceId)
                          : '/profile/devices?peer=' + encodeURIComponent(group.pairingId)
                      }
                    >
                      <img src={computer} alt="" />
                      <span>
                        <strong>{group.label}</strong>
                        <small>
                          {copy(peers.peerSessionStatus(group) ?? peers.peerDeviceStatus(group))}
                        </small>
                      </span>
                      <small>{copy(available ? '查看会话' : '检查设备')}</small>
                      <img src={next} alt="" />
                    </Link>
                    {active.map((row) => (
                      <Link
                        key={row.id + ':' + row.grantId}
                        to={peers.remoteSessionLink({
                          deviceId: group.deviceId,
                          pairingId: row.pairingId ?? group.pairingId,
                          sessionId: row.id,
                          grantId: row.grantId
                        })}
                        state={{ sessionReturnTo: pathname + search }}
                      >
                        <span>
                          <strong>{row.title || copy('新会话')}</strong>
                          {peers.peerSessionReadOnly(row.actions) && <small>{copy('只读')}</small>}
                        </span>
                        {row.liveRun && <small>{copy(runStatus[row.liveRun.status])}</small>}
                        <img src={next} alt="" />
                      </Link>
                    ))}
                  </section>
                );
              })
            )}
          </>
        )}
      </div>
    </main>
  );
}
