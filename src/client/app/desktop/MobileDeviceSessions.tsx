import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Link, useLocation } from 'react-router-dom';
import { useState } from 'react';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { homeDeviceParams, peerDirectoryView, peerHomePath } from './isDesktopHome';
import { Monitor, MonitorX, RefreshCw } from 'lucide-react';
import { Button, ContentState } from '@keeco/components/basic';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import './MobileDeviceSessions.css';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useRemoteSessionGroups, type RemoteSessionGroup } from '../session/useRemoteSessionGroups';
import { RemoteHomeComposer } from './RemoteHomeComposer';
import { MobileHistoryMore } from '../session/MobileHistoryMore';
import { RemoteSessionList } from '../session/RemoteSessionList';
import { ProjectMark } from '../session/ProjectAppearance';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import {
  peerDeviceStatus,
  peerSessionStatus
} from '@keeco/plugins/connections/client/peerSessionPresentation';

export function MobileDeviceSessions({
  deviceId,
  identity
}: {
  deviceId: string;
  identity?: string | undefined;
}) {
  const query = useRemoteSessionGroups(0, deviceId, true);
  const layout = useSharedSessionLayout();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const view = peerDirectoryView(params);
  const projectId = params.get('homeProject');
  const local = (
    <Link
      to={{ pathname: '/', search: homeDeviceParams(location.search, '').toString() }}
      replace
      onClick={(event) => {
        if (layout?.beforeNavigate?.() === false) event.preventDefault();
      }}
    >
      {interfaceCopy('切换到本机')}
    </Link>
  );
  const group = query.data?.groups.find((item) => item.deviceId === deviceId);
  const details = group
    ? '/profile/devices?peer=' + encodeURIComponent(group.pairingId)
    : '/profile/devices';
  const message = group && peerSessionStatus(group);
  const checking = query.isLoading || group?.state === 'checking';
  const readable = group?.state === 'available' && group.sessionsState !== 'unavailable';
  const showSessions = readable && (group.sessions.length > 0 || !!group.projects?.length);
  const refreshing = query.refreshingDevices.has(deviceId);
  const unverified = query.isError || group?.refreshFailed;
  const createPairing =
    !unverified && readable && group.canCreateSession
      ? (group.createPairingId ?? group.pairingId)
      : undefined;
  const project =
    projectId && createPairing && group?.composer?.projectCreation
      ? (group.projects?.find((item) => item.id === projectId) ??
        group.sessions.find((row) => row.grantId === createPairing && row.project?.id === projectId)
          ?.project)
      : undefined;
  const allProjects = (
    <Link className="mobile-peer-projects" to={peerHomePath(deviceId, 'projects')} replace>
      {interfaceCopy('全部项目')}
    </Link>
  );
  return (
    <>
      <div className="mobile-home-list mobile-remote-list">
        <section
          className="mobile-device-sessions"
          aria-label={group?.label ?? interfaceCopy('设备会话')}
        >
          {group &&
            (group.state === 'checking' || group.state === 'available') &&
            (!showSessions || unverified) && (
              <Link
                className="mobile-peer-summary"
                to={details}
                aria-label={interfaceCopy('设备详情')}
              >
                <Monitor size={18} aria-hidden />
                <strong>{group.label}</strong>
                <em data-pending={checking || unverified || undefined}>
                  {interfaceCopy(unverified ? '状态未更新' : peerDeviceStatus(group))}
                </em>
                <img src={next} alt="" />
              </Link>
            )}
          {checking ? (
            <ContentState busy title={interfaceCopy('正在读取会话…')} />
          ) : query.isError && !showSessions ? (
            <ContentState
              tone="error"
              title={interfaceCopy('设备会话读取失败')}
              actions={
                <>
                  <Button
                    mobileAction="primary"
                    icon={<RefreshCw size={16} />}
                    loading={query.isFetching}
                    onClick={() => void query.refetch()}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                  {local}
                </>
              }
            />
          ) : !group ? (
            <ContentState
              tone="warning"
              icon={<MonitorX size={32} />}
              title={interfaceCopy('此设备已不在连接列表中')}
              actions={
                <>
                  {local}
                  <Link to="/profile/devices">{interfaceCopy('检查设备')}</Link>
                </>
              }
            />
          ) : !readable ? (
            <ContentState
              tone={group.sessionsState === 'unavailable' ? 'error' : 'warning'}
              icon={
                group.state === 'available' ? undefined : (
                  <SpectrumIcon
                    name={group.state === 'blocked' ? 'shield' : 'desktop'}
                    size={134}
                    fitArtwork
                  />
                )
              }
              title={interfaceCopy(message!)}
              description={
                group.state === 'blocked'
                  ? interfaceCopy('请在「{{name}}」检查授权，再重新打开会话。', {
                      name: group.label
                    })
                  : group.state === 'unavailable'
                    ? interfaceCopy('请确认「{{name}}」已联网，且 KeeCo 正在运行。', {
                        name: group.label
                      })
                    : undefined
              }
              actions={
                <>
                  <Button
                    mobileAction="primary"
                    icon={<RefreshCw size={16} />}
                    loading={refreshing}
                    onClick={() => void query.refreshDevice(deviceId)}
                  >
                    {interfaceCopy('重试')}
                  </Button>
                  {local}
                  <Link to={details}>{interfaceCopy('检查设备')}</Link>
                </>
              }
            />
          ) : projectId !== null && !project ? (
            <ContentState
              title={interfaceCopy('无法在此项目中新建会话')}
              description={interfaceCopy(
                '请检查项目是否可用，以及对方设备是否允许在项目中新建会话。'
              )}
              actions={allProjects}
            />
          ) : project ? (
            <div className="agent-conversation-welcome mobile-peer-project" data-mobile-start>
              {allProjects}
              <div className="sess-project-context">
                <div className="sess-project-trigger">
                  <ProjectMark appearance={project.appearance} size={32} />
                  <span>{project.name}</span>
                </div>
                <span className="sess-project-local-context">
                  <Monitor size={14} aria-hidden />
                  {group.label}
                </span>
              </div>
            </div>
          ) : !showSessions ? (
            <ContentState
              icon={<SpectrumIcon name="desktop" size={134} fitArtwork />}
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
                    mobileAction="primary"
                    icon={<RefreshCw size={16} />}
                    loading={refreshing}
                    onClick={() => void query.refreshDevice(deviceId)}
                  >
                    {interfaceCopy('刷新会话')}
                  </Button>
                  <Link to={details}>{interfaceCopy('管理设备')}</Link>
                  {local}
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
                  {interfaceCopy(
                    query.isError
                      ? '设备列表读取失败'
                      : group.refreshFailed
                        ? '设备会话读取失败'
                        : message!
                  )}
                </StatusNotice>
              )}
              {view ? (
                <PeerDirectory key={view} group={group} view={view} hasOlder={query.hasOlder} />
              ) : (
                <RemoteSessionList
                  group={group}
                  home
                  beforeNavigate={layout?.beforeNavigate}
                  actions={
                    !unverified && (
                      <Link
                        className="mobile-directory-open"
                        to={details}
                        aria-label={interfaceCopy('设备详情')}
                        title={group.label}
                        onClick={(event) => {
                          if (layout?.beforeNavigate?.() === false) event.preventDefault();
                        }}
                      >
                        <Monitor size={17} aria-hidden />
                      </Link>
                    )
                  }
                />
              )}
              {!unverified && !group.canCreateSession && (
                <p className="mobile-peer-hint">
                  {interfaceCopy('仅显示对方设备已共享的会话。新建会话需要单独授权。')}
                </p>
              )}
            </>
          )}
          {projectId === null && readable && query.hasOlder && (
            <MobileHistoryMore
              active={!layout?.historyOpen}
              hasMore={query.hasOlder}
              loading={query.loadingOlder}
              failed={query.olderFailed}
              onLoad={query.loadOlder}
            />
          )}
        </section>
      </div>
      {checking && (
        <div className="mobile-peer-navigation">
          {local}
          <Link to={details}>{interfaceCopy('管理设备')}</Link>
        </div>
      )}
      {!view && identity && group && createPairing && (projectId === null || project) && (
        <RemoteHomeComposer
          identity={identity}
          deviceId={deviceId}
          pairingId={createPairing}
          label={group.label}
          composer={group.composer}
          projectId={project?.id}
          projectName={project?.name}
        />
      )}
    </>
  );
}

function PeerDirectory({
  group,
  view,
  hasOlder
}: {
  group: RemoteSessionGroup;
  view: 'projects' | 'search';
  hasOlder: boolean;
}) {
  const layout = useSharedSessionLayout();
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const projects = group.projects?.filter(
    (project) => !term || project.name.toLowerCase().includes(term)
  );
  const sessions = group.sessions.filter((row) => {
    if (view === 'projects' && !row.project) return false;
    return (
      !term ||
      row.project?.name.toLowerCase().includes(term) ||
      row.scheduledTaskName?.toLowerCase().includes(term) ||
      (row.title || interfaceCopy('新会话')).toLowerCase().includes(term)
    );
  });
  return (
    <>
      <UnifiedSearchInput
        presentation="mobile"
        value={search}
        onChange={setSearch}
        placeholder={interfaceCopy(view === 'projects' ? '搜索项目会话' : '搜索会话')}
      />
      {sessions.length || projects?.length ? (
        <RemoteSessionList
          key={String(Boolean(term))}
          group={{ ...group, sessions, projects: projects ?? [] }}
          home
          beforeNavigate={layout?.beforeNavigate}
        />
      ) : (
        !hasOlder && (
          <p role="status" className="mobile-peer-hint">
            {interfaceCopy(term ? '没有匹配的会话' : '还没有项目会话')}
          </p>
        )
      )}
    </>
  );
}
