import { useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { Button, ContentState } from '@keeco/components/basic';
import { ContentLoadingIsolation } from '@keeco/components/basic/ContentLoadingBoundary';
import { PageHeader, ListToolbar } from '@keeco/components/advanced/PageSkeletons';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useMeetingAgendaProject } from '@keeco/plugins/agenda/client';
import { projectHref } from '@keeco/plugins/projects/client/projectApi';
import { CreateProjectDialog, useProjectsCatalog } from './ProjectControls';
import { ProjectMark } from './ProjectAppearance';
import { ProjectDetails } from './ProjectViews';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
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
  const catalog = useProjectsCatalog();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const projectId = params.get('project');
  const contribution = useMeetingAgendaProject(projectId, authSubjectId(user));
  const [creating, setCreating] = useState(false);
  const search = params.get('q') ?? '';
  const filter = params.get('status') ?? 'all';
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
    <div className="project-management">
      {projectId ? (
        <ProjectDetails
          key={projectId}
          projectId={projectId}
          contribution={contribution}
          backHref={listHref}
        />
      ) : (
        <>
          <PageHeader
            title={interfaceCopy('项目')}
            actions={
              <Button
                type="primary"
                icon={<Plus size={16} aria-hidden />}
                disabled={catalog.loading || !catalog.available || Boolean(catalog.error)}
                onClick={() => setCreating(true)}
              >
                {interfaceCopy('新建项目')}
              </Button>
            }
          />
          <ListToolbar
            divided
            actions={
              <UnifiedSearchInput
                aria-label={interfaceCopy('搜索项目')}
                placeholder={interfaceCopy('搜索项目')}
                value={search}
                onChange={(value) => filterList('q', value)}
              />
            }
          >
            <div className="tm-option-pills" role="group" aria-label={interfaceCopy('项目状态')}>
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
                search || filter !== 'all' ? (
                  <Button onClick={() => navigate('/projects', { replace: true })}>
                    {interfaceCopy('清除筛选')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul
              className="project-management-list"
              aria-label={interfaceCopy('全部项目')}
              aria-busy={catalog.loading || undefined}
            >
              {shown.map((project) => (
                <li key={project.id}>
                  <Link className="project-management-project" to={detailHref(project.id)}>
                    <ProjectMark appearance={project.appearance} size={24} />
                    <span className="project-management-copy">
                      <strong>{project.name}</strong>
                      {project.description || project.localFolder ? (
                        <span>{project.description || project.localFolder?.path}</span>
                      ) : null}
                    </span>
                  </Link>
                  <div className="project-management-row-actions">
                    <NativeAgentBadge source={project.externalAgent} />
                    {project.lifecycle === 'archived' && <small>{interfaceCopy('已归档')}</small>}
                    <Link
                      to={detailHref(project.id)}
                      aria-label={interfaceCopy('{{v0}} 的会话', { v0: project.name })}
                    >
                      {interfaceCopy('会话')} <span>{project.sessionCount}</span>
                    </Link>
                    <Link
                      to={detailHref(project.id, 'memory')}
                      className="project-management-row-secondary"
                      aria-label={interfaceCopy('{{v0}} 的记忆', { v0: project.name })}
                    >
                      {interfaceCopy('记忆')}
                    </Link>
                  </div>
                </li>
              ))}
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
