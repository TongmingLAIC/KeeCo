import { ProjectCapability } from './workspace/ProjectCapability';
import type { SessionWorkspaceHost } from '@keeco/shared/pluginUI/sessionWorkspace';
import { useProjectFileRegistration } from './navigation/projectFileLauncher';
import { useEffect, useMemo, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import type { RegisterFileGuard } from './workspace/ProjectFileEditor';
import {
  projectFileTabKey,
  type ProjectFileRevision,
  type ProjectFileHost
} from '@keeco/shared/pluginUI/fileNavigation';
import { getProjectWorkspace } from './projectApi';
import { RepositoryComparisonWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryComparisonWorkspace';
import {
  repositoryComparisonTab,
  repositoryComparisonFromSearch
} from './workspace/repositoryComparisonTab';
import type { RepositoryComparisonReference } from '@keeco/contracts';
import { ProjectFileUpdates } from '@keeco/plugins/projects/client/workspace/ProjectFileUpdates';
import { RepositoryReviewWorkspace } from '@keeco/plugins/projects/client/workspace/RepositoryReviewWorkspace';
import { repositoryReviewTab, repositoryReviewFromSearch } from './workspace/repositoryReviewTab';
import type { RepositoryReviewReference } from '@keeco/contracts';
import {
  ProjectFileEditor,
  ProjectFileReader
} from '@keeco/plugins/projects/client/workspace/ProjectFileEditor';
import {
  ProjectGitWorkspace,
  projectWorkspaceChanges
} from '@keeco/plugins/projects/client/workspace/ProjectGitWorkspace';
import { ProjectEnvironment } from '@keeco/plugins/projects/client/workspace/ProjectEnvironment';
import { ProjectFilesHome } from '@keeco/plugins/projects/client/workspace/ProjectFilesNavigation';
import { ProjectReferencePreview } from '@keeco/plugins/projects/client/workspace/ProjectReferencePreview';

export type ProjectTab =
  | {
      key: string;
      kind: 'repository-comparison';
      title: string;
      reference: RepositoryComparisonReference;
    }
  | { key: string; kind: 'repository-review'; title: string; reference: RepositoryReviewReference }
  | {
      key: string;
      kind: 'project-file';
      title: string;
      projectId: string;
      path: string;
      preview?: boolean;
      revision?: ProjectFileRevision;
    }
  | {
      key: string;
      kind: 'git';
      title: string;
      projectId: string;
      focus?: { path: string; staged: boolean };
    }
  | {
      key: string;
      kind: 'project-files' | 'project-environment' | 'project-capability';
      title: string;
      projectId: string;
    }
  | {
      key: string;
      kind: 'project-reference';
      title: string;
      projectId: string;
      materialId: string;
    };

export function useProjectWorkspace({
  tabs,
  workspaceGuards,
  projectId,
  currentProjectId,
  sessionId,
  liveRunId,
  workspaceScope,
  mobile,
  enabled,
  createSession,
  onAsk,
  beforeNavigate,
  readRevision
}: {
  tabs: {
    tabs: ProjectTab[];
    active?: string | null;
    open: (tab: ProjectTab, options?: { replacePreviewKey?: string }) => void;
    relocateTabs: (kind: 'project-file', id: string, source: string, destination: string) => void;
    closeMany: (keys: string[]) => void;
  };
  workspaceGuards: {
    register: RegisterFileGuard;
    canClose: (key: string) => Promise<boolean>;
    canReplacePreview: (key: string) => boolean;
  };
  projectId: string | null;
  currentProjectId?: string | null;
  sessionId?: string;
  liveRunId?: string;
  workspaceScope: string;
  mobile: boolean;
  enabled: boolean;
  createSession?: SessionWorkspaceHost['createSession'];
  onAsk: SessionWorkspaceHost['onAsk'];
  beforeNavigate?: SessionWorkspaceHost['beforeNavigate'];
  readRevision?: (file: import('./session/ProjectRevisionBody').ProjectFileRevision) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const openTab = tabs.open;
  const setProjectFilesOpener = useProjectFileRegistration();
  const latestTabs = useRef(tabs);
  latestTabs.current = tabs;
  useEffect(() => {
    const comparison = repositoryComparisonFromSearch(location.search);
    if (comparison) {
      openTab(repositoryComparisonTab(comparison));
      const search = new URLSearchParams(location.search);
      search.delete('comparison');
      navigate({ pathname: location.pathname, search: search.toString() }, { replace: true });
      return;
    }
    const reference = repositoryReviewFromSearch(location.search);
    if (!reference) return;
    openTab(repositoryReviewTab(reference));
    const search = new URLSearchParams(location.search);
    search.delete('review');
    navigate({ pathname: location.pathname, search: search.toString() }, { replace: true });
  }, [location.pathname, location.search, navigate, openTab]);
  const capabilityProject = enabled && createSession ? (currentProjectId ?? projectId) : null;
  const openCapability = useMemo(
    () =>
      capabilityProject
        ? (id: string) => {
            if (id === capabilityProject)
              openTab({
                key: 'project-capability:' + id,
                kind: 'project-capability',
                projectId: id,
                title: interfaceCopy('能力调试')
              });
          }
        : undefined,
    [openTab, capabilityProject]
  );
  const opened = useRef<string | null>(null);
  useEffect(() => {
    if (
      !capabilityProject ||
      !openCapability ||
      opened.current === location.key ||
      new URLSearchParams(location.search).get('capability') !== '1'
    )
      return;
    opened.current = location.key;
    openCapability(capabilityProject);
  }, [location.key, location.search, capabilityProject, openCapability]);
  const pendingProjectChange = useRef<AbortController | null>(null);
  useEffect(
    () => () => pendingProjectChange.current?.abort(),
    [openTab, sessionId, currentProjectId]
  );
  const projectOpen = useMemo(() => {
    const openProjectFile: ProjectFileHost['openProjectFile'] = (id, path, options) => {
      pendingProjectChange.current?.abort();
      if (
        mobile &&
        enabled &&
        sessionId &&
        currentProjectId === id &&
        options?.revision &&
        readRevision
      ) {
        readRevision({ projectId: id, path, ...options.revision });
        return;
      }
      const preview = latestTabs.current.tabs.find(
        (tab) => tab.kind === 'project-file' && tab.preview
      );
      openTab(
        {
          key: projectFileTabKey(id, path, options?.revision),
          kind: 'project-file',
          projectId: id,
          path,
          title: path.split('/').at(-1) || path,
          ...(options?.preview ? { preview: true } : {}),
          ...(options?.revision ? { revision: options.revision } : {})
        },
        {
          replacePreviewKey:
            options?.preview && preview && workspaceGuards.canReplacePreview(preview.key)
              ? preview.key
              : undefined
        }
      );
    };
    const openGit = (projectId: string, focus?: { path: string; staged: boolean }) => {
      pendingProjectChange.current?.abort();
      openTab({
        key: `git:${projectId}`,
        kind: 'git',
        projectId,
        title: interfaceCopy('项目变更'),
        ...(focus ? { focus } : {})
      });
    };
    return {
      openProjectFile,
      openProjectChange: (projectId: string, path: string) => {
        pendingProjectChange.current?.abort();
        const request = new AbortController();
        pendingProjectChange.current = request;
        void getProjectWorkspace(projectId, request.signal)
          .then(
            ({ status }) => {
              if (request.signal.aborted) return;
              const entry =
                status.exitCode === 0 &&
                projectWorkspaceChanges(status).find((entry) => entry.path === path);
              if (entry && (entry.conflicted || entry.unstaged || entry.staged))
                openGit(projectId, {
                  path,
                  staged: entry.staged && !entry.unstaged && !entry.conflicted
                });
              else openProjectFile(projectId, path, { preview: true });
            },
            () => {
              if (!request.signal.aborted) openProjectFile(projectId, path, { preview: true });
            }
          )
          .finally(() => {
            if (pendingProjectChange.current === request) pendingProjectChange.current = null;
          });
      },
      openProjectReference: (id: string, materialId: string, title: string) =>
        openTab({
          key: `project-reference:${id}:${materialId}`,
          kind: 'project-reference',
          projectId: id,
          materialId,
          title
        }),
      openProjectFiles: (id: string) =>
        openTab({
          key: `project-files:${id}`,
          kind: 'project-files',
          projectId: id,
          title:
            latestTabs.current.tabs.find(
              (tab) => tab.kind === 'project-files' && tab.projectId === id
            )?.title ?? interfaceCopy('文件')
        }),
      openGit,
      openCapability,
      openEnvironment: (id: string) =>
        openTab({
          key: `project-environment:${id}`,
          kind: 'project-environment',
          projectId: id,
          title: interfaceCopy('项目依赖')
        }),
      openRepositoryComparison: (reference: RepositoryComparisonReference) =>
        openTab(repositoryComparisonTab(reference)),
      openRepositoryReview: (reference: RepositoryReviewReference) =>
        openTab(repositoryReviewTab(reference)),
      beforeFileChange: async (id: string, path: string) => {
        for (const tab of latestTabs.current.tabs)
          if (
            tab.kind === 'project-file' &&
            tab.projectId === id &&
            (!path || tab.path === path || tab.path.startsWith(path + '/')) &&
            !(await workspaceGuards.canClose(tab.key))
          )
            return false;
        return true;
      },
      fileMoved: (id: string, source: string, destination: string) =>
        latestTabs.current.relocateTabs('project-file', id, source, destination),
      fileRemoved: (id: string, path: string) =>
        latestTabs.current.closeMany(
          latestTabs.current.tabs
            .filter(
              (tab) =>
                tab.kind === 'project-file' &&
                tab.projectId === id &&
                (tab.path === path || tab.path.startsWith(path + '/'))
            )
            .map((tab) => tab.key)
        )
    };
  }, [
    openTab,
    openCapability,
    workspaceGuards.canReplacePreview,
    workspaceGuards.canClose,
    mobile,
    enabled,
    sessionId,
    currentProjectId,
    readRevision
  ]);
  useEffect(() => {
    setProjectFilesOpener?.((id, name) =>
      openTab({
        key: `project-files:${id}`,
        kind: 'project-files',
        projectId: id,
        title: interfaceCopy('{{v0}} · 文件', { v0: name })
      })
    );
    return () => setProjectFilesOpener?.(undefined);
  }, [setProjectFilesOpener, openTab]);

  return {
    desktopOnly: (tab: ProjectTab) =>
      tab.kind === 'git' || tab.kind === 'project-files' || tab.kind === 'project-capability',
    fileHost: projectOpen,
    effects:
      enabled &&
      hostCapability('resourceChangeFeed') &&
      [
        ...new Set([
          projectId,
          currentProjectId,
          ...tabs.tabs.flatMap((tab) => ('projectId' in tab ? [tab.projectId] : []))
        ])
      ]
        .filter((id): id is string => Boolean(id))
        .map((id) => <ProjectFileUpdates key={`${workspaceScope}:${id}`} projectId={id} />),
    render(tab: ProjectTab, actionsContainer: HTMLElement | null) {
      if (tab.kind === 'project-files')
        return <ProjectFilesHome key={tab.projectId} projectId={tab.projectId} />;
      if (tab.kind === 'project-reference')
        return (
          <ProjectReferencePreview
            key={tab.key}
            projectId={tab.projectId}
            materialId={tab.materialId}
          />
        );
      if (tab.kind === 'project-file')
        return tab.revision ? (
          <ProjectFileReader
            key={tab.key}
            projectId={tab.projectId}
            path={tab.path}
            revision={tab.revision}
          />
        ) : (
          <ProjectFileEditor
            projectId={tab.projectId}
            path={tab.path}
            tabKey={tab.key}
            actionsContainer={actionsContainer}
            registerGuard={workspaceGuards.register}
          />
        );
      if (tab.kind === 'git')
        return (
          <ProjectGitWorkspace
            projectId={tab.projectId}
            actionsContainer={actionsContainer}
            active={tabs.active === tab.key}
            focus={tab.focus}
          />
        );
      if (tab.kind === 'project-capability' && tab.projectId === capabilityProject && createSession)
        return (
          <ProjectCapability
            key={workspaceScope + tab.key}
            projectId={tab.projectId}
            active={tabs.active === tab.key}
            sessionId={sessionId}
            liveRunId={liveRunId}
            openFile={(path) => projectOpen.openProjectFile(tab.projectId, path)}
            ask={onAsk}
            createSession={createSession}
            beforeNavigate={beforeNavigate}
          />
        );
      if (tab.kind === 'project-environment')
        return <ProjectEnvironment projectId={tab.projectId} />;
      if (tab.kind === 'repository-comparison')
        return <RepositoryComparisonWorkspace reference={tab.reference} />;
      if (tab.kind === 'repository-review')
        return <RepositoryReviewWorkspace reference={tab.reference} />;
    }
  };
}
