import type { ProjectDirectory, PeerDirectory } from '@keeco/shared/pluginUI/workspaceDirectory';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Button,
  ContentState,
  IconButton,
  ListItemButton,
  LoadFailure,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileReturnHome } from '@keeco/components/mobile/MobileReturnHome';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import searchIcon from '@keeco/shared/assets/mobile/searchHome.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import computer from '@keeco/shared/assets/mobile/knowledge/device.svg';
import devices from '@keeco/shared/assets/mobile/knowledge/devices.svg';
import folder from '@keeco/shared/assets/mobile/knowledge/folder.svg';
import database from '@keeco/shared/assets/mobile/knowledge/database.svg';
import { useWorkspaceChrome } from '@keeco/shared/pluginUI/workspaceChrome';
import { homeDeviceParams } from '@keeco/shared/menu/homeDevice';
import { NativeFiles } from './NativeFiles';
import './MobileKnowledge.css';

const projectDirectory = optionalWorkspaceService<ProjectDirectory>('project.directory');
const peers = optionalWorkspaceService<PeerDirectory>('peer.directory');
const usePeerSessionDirectory = peers?.usePeerSessionDirectory ?? (() => undefined);

function Source({ icon, name, description }: { icon: string; name: string; description: string }) {
  return (
    <span className="mobile-knowledge-row">
      <span>
        <img src={icon} alt="" />
      </span>
      <span>
        <strong>{name}</strong>
        <small>{description}</small>
      </span>
      <img src={next} alt="" />
    </span>
  );
}

export function MobileKnowledge({
  search,
  onSearch,
  entries,
  onOpen,
  create,
  failure,
  loading,
  available
}: {
  search: string;
  onSearch: (value: string) => void;
  entries: { id: string; baseId: string; scope: 'self' | 'tenant'; name: string; meta: string }[];
  onOpen: (id: string, scope: 'self' | 'tenant') => void;
  create: ReactNode;
  failure: ReactNode;
  loading: boolean;
  available: boolean;
}) {
  const { DevicePicker } = useWorkspaceChrome();
  const { user } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const native = hostCapability('mobileRuntime');
  const subject = authSubjectId(user);
  const owner = subject && JSON.stringify([user?.tenantId, subject]);
  const source = native ? params.get('sources') : null;
  const filter =
    source === 'files' || source === 'projects' || source === 'devices' ? source : null;
  const showProjects = !filter || filter === 'projects';
  const showDevices = !filter || filter === 'devices';
  const showFiles = native && (filter === 'files' || (!filter && !!search.trim()));
  const label = copy(
    filter === 'files' ? '搜索文件' : filter === 'projects' ? '搜索项目' : '搜索资料来源'
  );
  const [searching, setSearching] = useState(!!search);
  const directory = usePeerSessionDirectory(0, undefined, !showDevices);
  const projects = useQuery({
    queryKey: ['knowledge-projects', authSubjectId(user), user?.tenantId],
    queryFn: projectDirectory?.listProjects,
    enabled: !!projectDirectory && showProjects,
    retry: false,
    staleTime: 30_000
  });
  const matches = (label: string) =>
    label.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase());
  const deviceRows =
    directory?.enabled && showDevices && directory.isSuccess
      ? (directory.data?.groups.filter((item) => matches(item.label)) ?? [])
      : [];
  const projectRows =
    showProjects && projects.isSuccess && projects.data.available
      ? projects.data.projects.filter((p) => p.lifecycle === 'active' && matches(p.name))
      : [];
  const preview = !search.trim() && !filter;
  const busy =
    loading || (showProjects && projects.isLoading) || (showDevices && directory?.isLoading);
  const hasRows = deviceRows.length || projectRows.length || entries.length;
  const parts = {
    title: (
      <span className="mobile-knowledge-title" data-android={androidPresentation() || undefined}>
        {copy('知识')}
      </span>
    ),
    actions: (
      <>
        <IconButton
          htmlType="button"
          label={label}
          aria-expanded={searching || !!search}
          icon={<img src={searchIcon} alt="" />}
          onClick={() => {
            if (searching || search) onSearch('');
            setSearching(!searching && !search);
          }}
        />
        <MobileReturnHome />
      </>
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  const choose = (id: string) => navigate(id ? '/?' + homeDeviceParams('', id) : '/');
  const banner = (
    <span className="mobile-knowledge-banner">
      <strong>
        {copy(
          available
            ? '知识库'
            : filter === 'devices'
              ? '设备会话'
              : filter === 'projects'
                ? '项目'
                : filter === 'files'
                  ? '本机文件'
                  : '资料来源'
        )}
      </strong>
      <span>
        {copy(
          filter === 'files'
            ? '浏览已生成的文件'
            : directory?.enabled
              ? '查看电脑共享会话'
              : '项目文件与参考资料'
        )}
      </span>
    </span>
  );
  return (
    <>
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      <section
        className="mobile-knowledge"
        data-native={native || undefined}
        aria-label={copy('知识')}
      >
        {searching || search ? (
          <UnifiedSearchInput
            autoFocus
            type="search"
            aria-label={label}
            placeholder={label}
            maxLength={native ? 200 : undefined}
            value={search}
            onChange={onSearch}
            allowClear
          />
        ) : directory?.enabled ? (
          <DevicePicker renderTrigger={() => banner} onSelect={choose} />
        ) : (
          banner
        )}
        {filter !== 'files' &&
          (!showFiles || hasRows || busy || directory?.isError || projects.isError) && (
            <header>
              <h2>
                {copy(
                  filter === 'devices'
                    ? '设备'
                    : filter === 'projects'
                      ? '项目'
                      : native
                        ? '设备与项目'
                        : '资料来源'
                )}
              </h2>
              {create}
            </header>
          )}
        {!available && params.has('id') && (
          <ContentState
            title={copy('当前设备尚未接入知识库')}
            actions={
              <Link to="/knowledge" replace>
                {copy('返回列表')}
              </Link>
            }
          />
        )}
        {failure}
        {showDevices && directory?.isError && (
          <LoadFailure title={copy('设备列表读取失败')} onRetry={directory.refetchDirectory} />
        )}
        {showProjects && projects.isError && (
          <LoadFailure title={copy('项目加载失败')} onRetry={projects.refetch} />
        )}
        {hasRows ? (
          <div className="mobile-knowledge-list">
            {peers &&
              deviceRows.slice(0, preview ? 1 : undefined).map((device) => (
                <Link
                  key={device.deviceId}
                  to={
                    device.state === 'blocked'
                      ? '/profile/devices?peer=' + encodeURIComponent(device.pairingId)
                      : '/?' + homeDeviceParams('', device.deviceId)
                  }
                >
                  <Source
                    icon={computer}
                    name={device.label}
                    description={copy(
                      peers.peerSessionStatus(device) ??
                        (device.state === 'available'
                          ? '查看电脑共享会话'
                          : peers.peerDeviceStatus(device))
                    )}
                  />
                </Link>
              ))}
            {projectDirectory &&
              projectRows.slice(0, preview ? 1 : undefined).map((project) => (
                <Link key={project.id} to={projectDirectory.projectManagementHref(project.id)}>
                  <Source
                    icon={folder}
                    name={project.name}
                    description={copy('项目文件与参考资料')}
                  />
                </Link>
              ))}
            {entries.map((row) => (
              <ListItemButton
                variant="row"
                key={row.id}
                onClick={() => onOpen(row.baseId, row.scope)}
              >
                <Source icon={database} name={row.name} description={row.meta} />
              </ListItemButton>
            ))}
          </div>
        ) : busy ? (
          <ContentState busy title={copy('正在读取资料…')} />
        ) : (
          !showFiles &&
          !failure &&
          (!showDevices || !directory?.isError) &&
          (!showProjects || !projects.isError) && (
            <ContentState
              title={copy(
                search
                  ? '没有匹配的结果'
                  : filter === 'devices'
                    ? '没有可连接的设备'
                    : available
                      ? '暂无知识库'
                      : '暂无项目'
              )}
              actions={search && <Button onClick={() => onSearch('')}>{copy('清除搜索')}</Button>}
            />
          )
        )}
        {showFiles && (
          <>
            <header>
              <h2>{copy('本机文件')}</h2>
            </header>
            {owner ? (
              <NativeFiles
                key={owner + ':' + search.trim()}
                owner={owner}
                query={search.trim()}
                onClear={() => onSearch('')}
              />
            ) : (
              <ContentState title={copy('文件列表暂时无法加载')} />
            )}
          </>
        )}
        <header>
          <h2>{copy('更多')}</h2>
        </header>
        <div className="mobile-knowledge-list">
          {directory?.enabled && (
            <DevicePicker
              renderTrigger={() => (
                <Source
                  icon={devices}
                  name={copy('切换设备')}
                  description={copy('选择资料所在的电脑')}
                />
              )}
              onSelect={choose}
            />
          )}
          {preview && projectRows.length > 1 && (
            <Link to="/projects">
              <Source
                icon={folder}
                name={copy('全部项目')}
                description={copy('项目文件与参考资料')}
              />
            </Link>
          )}
          <Link to="/files">
            <Source icon={folder} name={copy('本机文件')} description={copy('浏览已生成的文件')} />
          </Link>
        </div>
      </section>
    </>
  );
}
