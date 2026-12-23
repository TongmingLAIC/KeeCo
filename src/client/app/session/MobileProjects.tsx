import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { ProjectView } from '@keeco/contracts';
import {
  Button,
  ContentState,
  Drawer,
  Dropdown,
  IconButton,
  ListItemButton
} from '@keeco/components/basic';
import { ChevronLeft } from 'lucide-react';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { MobileActionBar } from '@keeco/components/mobile/MobileActionBar';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileTopBar, type MobileBack } from '@keeco/components/mobile/MobileTopBar';
import { FileTypeIcon } from '@keeco/components/advanced/fileExplorer/FileTypeIcon';
import { MobileProjectProgress, useProjectTodos } from './MobileProjectProgress';
import {
  materialStatus,
  ProjectReferences
} from '@keeco/plugins/projects/client/workspace/ProjectReferenceManager';
import { useProjectReferences } from '@keeco/plugins/projects/client/workspace/useProjectReferences';
import { ProjectReferencePreview } from '@keeco/plugins/projects/client/workspace/ProjectReferencePreview';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import openIcon from '@keeco/shared/assets/mobile/arrowUpRight.svg';
import nextIcon from '@keeco/shared/assets/mobile/chevronRight.svg';
import referencesIcon from '@keeco/shared/assets/mobile/projects/references.svg';
import settingsIcon from '@keeco/shared/assets/mobile/projects/settings.svg';
import menuIcon from '@keeco/shared/assets/mobile/projects/ellipsis.svg';
import pinIcon from '@keeco/shared/assets/mobile/pin.svg';
import moreIcon from '@keeco/shared/assets/mobile/search/more.svg';
import { mobileSessionTime } from '../desktop/mobileSessionTime';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { ProjectMark } from './ProjectAppearance';
import { MobileReturnHome } from '../workspace/MobileReturnHome';
import { projectNavigationKey, readProjectNavigation } from './projectNavigationPreferences';
import './MobileProjects.css';

function MobileProjectHeader({
  title,
  actions,
  back
}: {
  title: string;
  actions: ReactNode;
  back?: MobileBack;
}) {
  const parts = {
    title: <span className="mobile-project-page-title">{title}</span>,
    actions,
    back
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  return hoisted ? chrome : <MobileTopBar {...parts} />;
}

function usePinnedProjects() {
  const { user } = useAuth();
  return readProjectNavigation(projectNavigationKey(user)).pinned;
}

function ProjectBanner({
  project,
  href,
  pinned,
  todosOpen = false,
  closeTodos
}: {
  project: ProjectView;
  href: string;
  pinned: boolean;
  todosOpen?: boolean;
  closeTodos?: () => void;
}) {
  const { enabled, query, todos } = useProjectTodos([project], 'all');
  const { isError, hasNextPage } = query;
  const archived = project.lifecycle === 'archived';
  return (
    <>
      <Link className="mobile-project-banner" to={href}>
        <span className="mobile-project-state">
          {pinned && !archived && <img src={pinIcon} alt="" />}
          {interfaceCopy(archived ? '已归档' : pinned ? '置顶项目' : '进行中')}
          <span>
            <img src={openIcon} alt="" />
          </span>
        </span>
        <strong title={project.name}>{project.name}</strong>
        {project.description && <span title={project.description}>{project.description}</span>}
        <MobileProjectProgress todos={todos} sessionCount={project.sessionCount} />
        {project.updatedAt && (
          // The desktop project heading dates the project with 创建于 and 更新于;
          // the phone banner must keep both.
          <span className="mobile-project-updated">
            <time dateTime={project.createdAt}>
              {interfaceCopy('创建于 {{time}}', { time: formatDateTime(project.createdAt) })}
            </time>
            {' · '}
            <time dateTime={project.updatedAt}>
              {interfaceCopy('更新于 {{time}}', { time: formatDateTime(project.updatedAt) })}
            </time>
          </span>
        )}
      </Link>
      {closeTodos && (
        <BottomSheet title={interfaceCopy('待办')} open={todosOpen} onClose={closeTodos}>
          {!enabled || isError ? (
            <ContentState
              tone="error"
              title={interfaceCopy('待办读取失败')}
              actions={
                enabled && (
                  <Button onClick={() => void query.refetch()}>{interfaceCopy('重试')}</Button>
                )
              }
            />
          ) : query.isPending || hasNextPage ? (
            <ContentState busy title={interfaceCopy('加载中…')} />
          ) : todos.length ? (
            <ul className="mobile-project-rows">
              {todos.map((todo) => (
                <li key={todo.id}>
                  <Link
                    to={applicationCatalog.todos.href + '&todoId=' + encodeURIComponent(todo.id)}
                  >
                    <span className="mobile-project-copy">
                      <strong>{todo.title}</strong>
                      <small>{interfaceCopy(todo.completed ? '已完成' : '未完成')}</small>
                    </span>
                    <img src={nextIcon} alt="" />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <ContentState title={interfaceCopy('暂无待办')} />
          )}
        </BottomSheet>
      )}
    </>
  );
}

export function MobileProjectListTools({
  projects,
  detailHref,
  search,
  archived,
  onSearch,
  onToggleArchive,
  onCreate,
  disabled
}: {
  projects: ProjectView[];
  detailHref: (id: string) => string;
  search: string;
  archived: boolean;
  onSearch: (value: string) => void;
  onToggleArchive: () => void;
  onCreate: () => void;
  disabled: boolean;
}) {
  const pinned = usePinnedProjects();
  const featured = projects.find((project) => pinned.includes(project.id)) ?? projects[0];
  return (
    <>
      <MobileProjectHeader title={interfaceCopy('项目')} actions={<MobileReturnHome />} />
      {featured && !archived && !search.trim() && (
        <ProjectBanner
          project={featured}
          href={detailHref(featured.id)}
          pinned={pinned.includes(featured.id)}
        />
      )}
      <UnifiedSearchInput
        className="mobile-project-search"
        presentation="mobile"
        placeholder={interfaceCopy('搜索项目')}
        value={search}
        onChange={onSearch}
      />
      <div className="mobile-project-section-heading">
        <h2>{interfaceCopy(archived ? '已归档' : '进行中')}</h2>
        <Button type="link" inline onClick={onToggleArchive}>
          {interfaceCopy(archived ? '进行中' : '查看归档')} <img src={moreIcon} alt="" />
        </Button>
      </div>
      <MobileActionBar
        className="mobile-project-action-bar"
        primary={
          <Button mobileAction="primary" block disabled={disabled} onClick={onCreate}>
            {interfaceCopy('新建项目')}
          </Button>
        }
      />
    </>
  );
}

export function MobileProjectRow({ project, href }: { project: ProjectView; href: string }) {
  const appearance = project.appearance;
  const standard =
    !appearance ||
    (appearance.kind === 'icon' &&
      appearance.value === 'folder' &&
      appearance.color === 'default' &&
      !appearance.filled);
  return (
    <li>
      <Link to={href}>
        <span className="mobile-project-art">
          {standard ? (
            <SpectrumIcon name="project" fitArtwork size={30.462} />
          ) : (
            <ProjectMark appearance={appearance} size={26} />
          )}
        </span>
        <span className="mobile-project-copy">
          <strong>{project.name}</strong>
          <small>
            <NativeAgentBadge source={project.externalAgent} />
            <span>
              {project.description ||
                project.localFolder?.path ||
                interfaceCopy('{{count}} 个会话', { count: project.sessionCount })}
            </span>
            <time dateTime={project.createdAt}>
              {interfaceCopy('创建于 {{time}}', { time: mobileSessionTime(project.createdAt) })}
            </time>
            {' · '}
            <time dateTime={project.updatedAt}>
              {interfaceCopy('更新于 {{time}}', { time: mobileSessionTime(project.updatedAt) })}
            </time>
          </small>
        </span>
        <img src={nextIcon} alt="" />
      </Link>
    </li>
  );
}

export function MobileProjectOverview({
  project,
  settingsHref,
  back,
  listHref,
  views,
  onView,
  startConversation,
  search,
  onSearch,
  children
}: {
  project: ProjectView;
  settingsHref: string;
  back: MobileBack;
  listHref: string;
  views: { key: string; label: string }[];
  onView: (view: string) => void;
  startConversation: () => void;
  search: string;
  onSearch: (value: string) => void;
  children: ReactNode;
}) {
  const pinned = usePinnedProjects().includes(project.id);
  const [sheet, setSheet] = useState<'todos' | 'references'>();
  const [searching, setSearching] = useState(Boolean(search));
  const actions = [
    { key: 'settings', label: interfaceCopy('项目设置') },
    { key: 'search', label: interfaceCopy('搜索项目会话') },
    ...views.filter((item) => item.key !== 'sessions' && item.key !== 'files')
  ];
  return (
    <>
      <MobileProjectHeader
        title={interfaceCopy('项目空间')}
        back={back}
        actions={
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: actions,
              onClick: ({ key }) => (key === 'search' ? setSearching(true) : onView(key))
            }}
          >
            <IconButton
              label={interfaceCopy('项目操作')}
              aria-haspopup="menu"
              icon={<img src={menuIcon} alt="" />}
            />
          </Dropdown>
        }
      />
      <ProjectBanner
        project={project}
        href={settingsHref}
        pinned={pinned}
        todosOpen={sheet === 'todos'}
        closeTodos={() => setSheet(undefined)}
      />
      <div className="mobile-project-resources">
        {(
          [
            ['folder', '文件', () => onView('files')],
            ['collection', '参考', () => setSheet('references')],
            ['task', '待办', () => setSheet('todos')],
            ['settings', '项目设置', () => onView('settings')]
          ] as const
        ).map(([icon, label, open]) => (
          <ListItemButton variant="cell" key={icon} onClick={open}>
            <span className="mobile-project-resource">
              {icon === 'collection' || icon === 'settings' ? (
                <img
                  alt=""
                  width={29}
                  height={29}
                  src={icon === 'collection' ? referencesIcon : settingsIcon}
                />
              ) : (
                <SpectrumIcon name={icon} fitArtwork size={28.769} />
              )}
              {interfaceCopy(label)}
            </span>
          </ListItemButton>
        ))}
      </div>
      <div className="mobile-project-section-heading">
        <h2>{interfaceCopy('项目会话')}</h2>
        <Link to={listHref}>
          {interfaceCopy('全部项目')} <img src={moreIcon} alt="" />
        </Link>
      </div>
      {searching && (
        <UnifiedSearchInput
          className="mobile-project-search"
          presentation="mobile"
          placeholder={interfaceCopy('搜索项目会话')}
          autoFocus
          value={search}
          onChange={onSearch}
          onBlur={() => {
            if (!search) setSearching(false);
          }}
        />
      )}
      {children}
      <MobileActionBar
        className="mobile-project-action-bar"
        secondary={
          <Button mobileAction="secondary" block onClick={() => onView('files')}>
            {interfaceCopy('项目文件')}
          </Button>
        }
        primary={
          <Button
            mobileAction="primary"
            block
            disabled={project.lifecycle !== 'active'}
            onClick={startConversation}
          >
            {interfaceCopy('新会话')}
          </Button>
        }
      />
      <BottomSheet
        title={interfaceCopy('项目参考')}
        open={sheet === 'references'}
        onClose={() => setSheet(undefined)}
      >
        {sheet === 'references' &&
          (hostCapability('mobileRuntime') ? (
            <MobileProjectMaterials projectId={project.id} />
          ) : (
            <ProjectReferences projectId={project.id} active={project.lifecycle === 'active'} />
          ))}
      </BottomSheet>
    </>
  );
}

export function MobileProjectFiles({
  project,
  settingsHref
}: {
  project: ProjectView;
  settingsHref: string;
}) {
  const pinned = usePinnedProjects().includes(project.id);
  return (
    <>
      <ProjectBanner project={project} href={settingsHref} pinned={pinned} />
      <h2>
        {interfaceCopy('项目参考固定版本')} · {interfaceCopy('只读')}
      </h2>
      <MobileProjectMaterials projectId={project.id} />
    </>
  );
}

function MobileProjectMaterials({ projectId }: { projectId: string }) {
  const { references, error, retry } = useProjectReferences(projectId);
  const [selected, select] = useState<string>();
  if (error)
    return (
      <ContentState
        tone="error"
        title={error}
        actions={<Button onClick={retry}>{interfaceCopy('重试')}</Button>}
      />
    );
  if (!references) return <ContentState busy title={interfaceCopy('读取项目参考…')} />;
  if (!references.length) return <ContentState title={interfaceCopy('尚未添加项目参考')} />;
  return (
    <>
      <ul className="mobile-project-rows">
        {references.map((material) => (
          <li key={material.id}>
            <ListItemButton
              className="mobile-project-material"
              disabled={material.source === 'missing'}
              onClick={() => select(material.id)}
              aria-haspopup="dialog"
            >
              <span className="mobile-project-art">
                <FileTypeIcon name={material.title} extension={material.format} size={24} />
              </span>
              <span className="mobile-project-copy">
                <strong>{material.title}</strong>
                <small>
                  {interfaceCopy('项目参考')} ·{' '}
                  {interfaceCopy('{{v0}} · 固定 v{{v1}}', {
                    v0: material.format,
                    v1: material.pinnedVersion
                  })}{' '}
                  · {materialStatus(material).label}
                </small>
                {material.addedAt && (
                  // The desktop reference list dates each reference with addedAt;
                  // the phone must keep when it was pinned, not just its version.
                  <small>
                    <time dateTime={material.addedAt}>
                      {interfaceCopy('加入于 {{time}}', {
                        time: new Date(material.addedAt).toLocaleDateString(interfaceLocale())
                      })}
                    </time>
                  </small>
                )}
              </span>
              {material.source !== 'missing' && <img src={nextIcon} alt="" />}
            </ListItemButton>
          </li>
        ))}
      </ul>
      <Drawer
        open={Boolean(selected)}
        title={interfaceCopy('项目参考固定版本')}
        closable={{ placement: 'start', 'aria-label': interfaceCopy('返回文件列表') }}
        closeIcon={<ChevronLeft size={21} aria-hidden />}
        bodyLayout="canvas"
        overlaySize="wide"
        rootClassName="sess-remote-files"
        classNames={{
          section: 'sess-remote-files-section',
          header: 'sess-remote-files-header',
          close: 'sess-remote-files-close',
          title: 'sess-remote-files-title',
          body: 'sess-remote-files-body'
        }}
        onClose={() => {
          select(undefined);
          retry();
        }}
        destroyOnHidden
      >
        {selected && (
          <ProjectReferencePreview key={selected} projectId={projectId} materialId={selected} />
        )}
      </Drawer>
    </>
  );
}
