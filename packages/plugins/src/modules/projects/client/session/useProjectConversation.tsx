import { useState, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { ProjectView } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { projectManagementHref, projectHref } from '../projectApi';
import { ProjectConversationStart } from './ProjectConversationStart';
import { SessionConversationTitle } from './SessionProjectTitle';
export function useProjectConversation({
  sessionId,
  currentProjectId,
  subjectId,
  local,
  mobile,
  projects,
  beforeNavigate
}: {
  sessionId?: string;
  currentProjectId?: string | null;
  subjectId?: string;
  local: boolean;
  mobile: boolean;
  projects?: readonly { id: string; name: string; lifecycle: string }[];
  beforeNavigate?: () => boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(location.search);
  const projectId = sessionId ? null : params.get('project');
  const key = JSON.stringify([subjectId, projectId]);
  const [ready, setReady] = useState<string>();
  const [draft, setDraft] = useState<{ key: string; project: ProjectView }>();
  const onProject = useCallback(
    (project?: ProjectView) => setDraft(project ? { key, project } : undefined),
    [key]
  );
  const loaded = draft?.key === key ? draft.project : undefined;
  const onAvailability = useCallback(
    (available: boolean) => setReady(available ? key : undefined),
    [key]
  );
  const active =
    local && mobile && currentProjectId
      ? projects?.find((p) => p.id === currentProjectId)
      : undefined;
  const scoped = local && currentProjectId && location.state?.mobileSwitchSession === true;
  return {
    projectId,
    Title: SessionConversationTitle,
    titleProps: {
      projectId: local && !mobile ? (currentProjectId ?? projectId) : null,
      draftProject: projectId ? (loaded ?? null) : undefined
    },
    source: loaded?.externalAgent,
    ready: !projectId || ready === key,
    start: projectId ? (
      <ProjectConversationStart
        key={key}
        projectId={projectId}
        onAvailability={onAvailability}
        onProject={onProject}
      />
    ) : null,
    focusRequest: projectId && params.get('compose') === '1' ? location.key : undefined,
    returnTo: scoped ? projectManagementHref(currentProjectId) : undefined,
    draftReturn: projectId
      ? { href: projectManagementHref(projectId), label: interfaceCopy('返回项目') }
      : undefined,
    change: (next: string | null) =>
      navigate(next ? '/session?project=' + encodeURIComponent(next) + '&compose=1' : '/session'),
    action: active
      ? {
          icon: 'project' as const,
          label: interfaceCopy('所属项目'),
          description: active.name,
          onClick: () => {
            if (beforeNavigate?.() !== false) navigate(projectManagementHref(active.id));
          }
        }
      : undefined,
    newConversation:
      active?.lifecycle === 'active' ? projectHref(active.id) + '&compose=1' : undefined
  };
}
