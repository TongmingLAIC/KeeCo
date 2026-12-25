import { useId, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Folder, Layers, MessageSquare, Plus } from 'lucide-react';
import type { ProjectView } from '@keeco/contracts';
import { Button, ContentState } from '@keeco/components/basic';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { PageHeader, ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useMeetingAgendaProject } from '@keeco/plugins/agenda/client';
import { projectHref, projectManagementHref } from '../projectApi';
import { CreateProjectDialog, useProjectsCatalog } from '../session/ProjectControls';
import { ProjectMark } from '../session/ProjectAppearance';
import { ProjectDetails } from './ProjectViews';
import { MobileProjectListTools, MobileProjectRow } from './MobileProjects';
import { useProjectTabs } from '@keeco/shared/pluginUI/projectTabs';
import { useWorkspaceMainTabs } from '@keeco/shared/pluginUI/workspaceMainTabs';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
import './ProjectsPage.css';

export default function ProjectsPage() {
  useInterfaceLanguage();
  const mainTabs = useWorkspaceMainTabs();
  const location = useLocation();
  const signedIn = useSignedIn();
  // The unified workspace retired the standalone projects window: a legacy
  // /projects deep link hands its search (project, tab, filters) to the
  // session window, where the project details main tab takes over.
  if (mainTabs)
    return (
      <Navigate to={'/session' + location.search + location.hash} replace state={location.state} />
    );
  return signedIn ? (
    <ContentLoadingIsolation>
      <ProjectManagement />
    </ContentLoadingIsolation>
  ) : (
    <GuestAccessEmpty description={interfaceCopy('登录后查看项目')} />
  );
}

function ProjectManagement() {
  const mobile = useMobileForm();
  const catalog = useProjectsCatalog();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const projectId = params.get('project');
  const contributions = useProjectTabs({ projectId, subjectId: authSubjectId(user) });
  const [creating, setCreating] = useState(false);
  const search = params.get('q') ?? '';
  const filter = params.get('status') ?? (mobile ? 'active' : 'all');
  const disableCreate = catalog.loading || !catalog.available || Boolean(catalog.error);
  const listParams = new URLSearchParams();
  for (const key of ['q', 'status']) {
    const value = params.get(key);
    if (value) listParams.set(key, value);
  }
  const listHref = '/projects' + (listParams.size ? '?' + listParams : '');
  const detailHref = (id: string, tab = 'sessions') => {
    const next = new URLSearchParams(listParams);
    next.set('project', id);
    next.set('tab', tab);
    return '/projects?' + next;
  };
  function filterList(key: string, value: string) {
    const next = new URLSearchParams(listParams);
    if (value && value !== 'all') next.set(key, value);
    else next.delete(key);
    navigate('/projects' + (next.size ? '?' + next : ''), { replace: true });
  }
  const shown = catalog.projects
    .filter((project) => filter === 'all' || project.lifecycle === filter)
    .filter((project) =>
      [project.name, project.description, project.localFolder?.path ?? '']
        .join(' ')
        .toLocaleLowerCase()
        .includes(search.trim().toLocaleLowerCase())
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <div className="project-management" data-mobile-projects={mobile || undefined}>
      {projectId ? (
        <ProjectDetails
          key={projectId}
          projectId={projectId}
          contributions={contributions}
          backHref={listHref}
        />
      ) : (
        <>
          {mobile ? (
            <MobileProjectListTools
              projects={catalog.error || !catalog.available ? [] : shown}
              detailHref={detailHref}
              search={search}
              archived={filter === 'archived'}
              onSearch={(value) => filterList('q', value)}
              onToggleArchive={() =>
                filterList('status', filter === 'archived' ? 'active' : 'archived')
              }
              disabled={disableCreate}
              onCreate={() => setCreating(true)}
            />
          ) : (
            <>
              <PageHeader
                title={interfaceCopy('项目')}
                primaryAction={
                  <Button
                    type="primary"
                    className="project-management-create"
                    icon={<Plus size={16} aria-hidden />}
                    disabled={disableCreate}
                    onClick={() => setCreating(true)}
                  >
                    {interfaceCopy('新建项目')}
                  </Button>
                }
              />
              <ListToolbar
                actions={
                  <UnifiedSearchInput
                    className="project-management-search"
                    presentation="picker"
                    classNames={{ prefix: 'project-management-search-icon' }}
                    aria-label={interfaceCopy('搜索项目')}
                    placeholder={interfaceCopy('搜索项目')}
                    value={search}
                    onChange={(value) => filterList('q', value)}
                  />
                }
              >
                <div
                  className="tm-option-pills keeco-toolbar-options"
                  role="group"
                  aria-label={interfaceCopy('项目状态')}
                >
                  {[
                    ['all', '全部'],
                    ['active', '进行中'],
                    ['archived', '已归档']
                  ].map(([value, label]) => (
                    <Button
                      key={value}
                      aria-pressed={filter === value}
                      onClick={() => filterList('status', value)}
                    >
                      {interfaceCopy(label)}
                    </Button>
                  ))}
                </div>
              </ListToolbar>
            </>
          )}
          {catalog.loading && !catalog.available ? (
            <ContentState busy title={interfaceCopy('正在读取项目…')} />
          ) : catalog.error || !catalog.available ? (
            <ContentState
              tone="error"
              title={catalog.error || interfaceCopy('项目暂不可用，请重试。')}
              actions={
                <Button type="primary" onClick={catalog.retry}>
                  {interfaceCopy('重试')}
                </Button>
              }
            />
          ) : !shown.length ? (
            <ContentState
              layout="fill"
              title={interfaceCopy(search.trim() ? '没有匹配的项目' : '暂无项目')}
              actions={
                search || filter !== (mobile ? 'active' : 'all') ? (
                  <Button onClick={() => navigate('/projects', { replace: true })}>
                    {interfaceCopy('清除筛选')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul
              className={mobile ? 'mobile-project-rows' : 'project-management-list'}
              role="list"
              aria-label={interfaceCopy('全部项目')}
              aria-busy={catalog.loading || undefined}
            >
              {shown.map((project) =>
                mobile ? (
                  <MobileProjectRow
                    key={project.id}
                    project={project}
                    href={detailHref(project.id)}
                  />
                ) : (
                  <ProjectCard
                    key={project.id}
                    project={project}
                    sessionsHref={detailHref(project.id)}
                    memoryHref={detailHref(project.id, 'memory')}
                  />
                )
              )}
            </ul>
          )}
        </>
      )}
      <CreateProjectDialog
        open={creating}
        onClose={() => setCreating(false)}
        onCreated={(project) => {
          setCreating(false);
          // A new project lands in its conversation; a folder- or workspace-bound
          // one also opens the files container via the files=1 intent SessionPage consumes.
          navigate(
            projectHref(project.id) + (project.localFolder ? '&compose=1&files=1' : '&compose=1')
          );
        }}
      />
    </div>
  );
}

function ProjectCard({
  project,
  sessionsHref,
  memoryHref
}: {
  project: ProjectView;
  sessionsHref: string;
  memoryHref: string;
}) {
  const countId = useId();
  const archived = project.lifecycle === 'archived';
  return (
    <li className="project-management-card" data-archived={archived || undefined}>
      <Link className="project-management-project" to={sessionsHref}>
        <ProjectMark appearance={project.appearance} size={26} />
        <div className="project-management-copy">
          <div className="project-management-title">
            <strong>{project.name}</strong>
            {archived && (
              <span className="project-management-archived">{interfaceCopy('已归档')}</span>
            )}
            <NativeAgentBadge source={project.externalAgent} />
          </div>
          {project.description && (
            <div className="project-management-description" title={project.description}>
              {project.description}
            </div>
          )}
          {project.localFolder && (
            <div className="project-management-folder" title={project.localFolder.path}>
              <Folder size={14} aria-hidden />
              <span>{project.localFolder.path}</span>
            </div>
          )}
          <div className="project-management-updated">
            <time dateTime={project.createdAt}>
              {interfaceCopy('创建于 {{time}}', { time: formatDateTime(project.createdAt) })}
            </time>
            {' · '}
            <time dateTime={project.updatedAt}>
              {interfaceCopy('更新于 {{time}}', { time: formatDateTime(project.updatedAt) })}
            </time>
          </div>
        </div>
      </Link>
      <div className="project-management-card-actions">
        <Link
          to={sessionsHref}
          aria-label={interfaceCopy('{{v0}} 的会话', { v0: project.name })}
          aria-describedby={countId}
        >
          <MessageSquare size={18} aria-hidden />
          {interfaceCopy('会话')}
          <span className="project-management-session-count" id={countId}>
            {project.sessionCount}
          </span>
        </Link>
        <Link to={memoryHref} aria-label={interfaceCopy('{{v0}} 的记忆', { v0: project.name })}>
          <Layers size={18} aria-hidden />
          {interfaceCopy('记忆')}
        </Link>
      </div>
    </li>
  );
}
