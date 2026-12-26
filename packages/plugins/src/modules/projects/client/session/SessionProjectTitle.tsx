import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import type { ProjectView } from '@keeco/contracts';
import { ProjectMark } from './ProjectAppearance';
import { ProjectFolderSummary } from './ProjectFolderSummary';
import { getProject, projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { useWorkspaceMainTabs } from '@keeco/shared/pluginUI/workspaceMainTabs';

export function SessionConversationTitle({
  projectId,
  draftProject,
  title,
  origin
}: {
  projectId: string | null | undefined;
  draftProject?: ProjectView | null;
  title: string | undefined;
  origin?: string | undefined;
}) {
  if (!projectId && !title) return null;
  return (
    <div className="sess-conversation-title">
      {projectId && (
        <SessionProjectTitle
          key={projectId}
          projectId={projectId}
          showFolders={!!title}
          draftProject={draftProject}
        />
      )}
      {projectId && title && <ChevronRight size={14} aria-hidden />}
      {title && (
        <div className="sess-conversation-name">
          <h1 title={title}>{title}</h1>
          {origin && <small>{origin}</small>}
        </div>
      )}
    </div>
  );
}

function SessionProjectTitle({
  projectId,
  draftProject,
  showFolders
}: {
  projectId: string;
  draftProject?: ProjectView | null;
  showFolders: boolean;
}) {
  useInterfaceLanguage();
  const panel = useWorkspaceMainTabs();
  const [saved, setProject] = useState<ProjectView>();
  const project = draftProject === undefined ? saved : draftProject;
  const managed = draftProject !== undefined;
  const [revision, setRevision] = useState(0);
  const name = project?.name ?? interfaceCopy('项目');
  useEffect(() => {
    if (managed) return;
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener('keeco-projects-changed', refresh);
    return () => window.removeEventListener('keeco-projects-changed', refresh);
  }, [managed]);
  useEffect(() => {
    if (managed) return;
    let active = true;
    setProject(undefined);
    void getProject(projectId)
      .then(({ project }) => {
        if (active) setProject(project);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [projectId, revision, managed]);
  return (
    <>
      <Link
        className="sess-project-title"
        to={projectManagementHref(projectId)}
        title={name}
        onClick={(event) => {
          // The unified workspace opens the project details main tab in place;
          // other hosts keep the projects window deep link in the href.
          if (!panel) return;
          event.preventDefault();
          panel.openProject(projectId);
        }}
      >
        <ProjectMark appearance={project?.appearance} size={16} />
        <span>{name}</span>
      </Link>
      {showFolders && project && <ProjectFolderSummary project={project} compact />}
    </>
  );
}
