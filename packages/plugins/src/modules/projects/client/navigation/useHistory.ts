import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionSummary } from '@keeco/shared/pluginUI/sessionHistory';
import { useProjectsCatalog } from '../session/ProjectControls';
import { projectNavigationGroups } from '../session/projectNavigationGroups';
import { projectManagementHref } from '../projectApi';
import type { ProjectDisplayMode } from '../session/projectNavigationPreferences';

type OpenFiles = (id: string, name: string) => void;
export interface SessionNavigationContext {
  setProjectFilesOpener?: (open: OpenFiles | undefined) => void;
  openProjectFiles?: OpenFiles;
}
function useNavigation(enabled: boolean) {
  const catalog = useProjectsCatalog(enabled);
  const projectNames = useMemo(() => {
    const names = new Map(catalog.projects.map(({ id, name }) => [id, name]));
    for (const group of projectNavigationGroups(catalog.projects)) {
      for (const member of group.members) names.set(member.id, group.name);
    }
    return (id?: string | null) => (id ? names.get(id) : undefined);
  }, [catalog.projects]);
  return { catalog, projectNames };
}

export function useHistory(
  {
    enabled,
    loaded,
    sessions,
    activeId,
    activeSession,
    mobile,
    beforeNavigate,
    closeHistory,
    openHistory
  }: {
    enabled: boolean;
    loaded: boolean;
    sessions: SessionSummary[];
    activeId: string | null | undefined;
    activeSession: { id: string; projectId?: string | null } | null;
    mobile: boolean;
    beforeNavigate(): boolean;
    closeHistory(): void;
    openHistory(): void;
  },
  grouped: (entry: SessionSummary) => boolean
) {
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (new URLSearchParams(location.search).get('navigation') === 'projects') openHistory();
  }, [location.pathname, location.search, openHistory]);

  const [displayMode, setDisplayMode] = useState<ProjectDisplayMode>('project');
  const { catalog, projectNames } = useNavigation(enabled);
  const projectFilesOpener = useRef<OpenFiles | undefined>(undefined);
  const context = useMemo<SessionNavigationContext>(
    () => ({
      setProjectFilesOpener(open) {
        projectFilesOpener.current = open;
      },
      openProjectFiles: (id, name) => {
        if (hostCapability('mobileRuntime')) {
          if (beforeNavigate()) navigate(projectManagementHref(id) + '&tab=files');
          return;
        }
        projectFilesOpener.current?.(id, name);
        if (mobile) closeHistory();
      }
    }),
    [mobile, beforeNavigate, navigate, closeHistory]
  );
  const historyFirst = displayMode === 'recent';
  const { visible, sections } = useMemo(() => {
    const visible: SessionSummary[] = [];
    const sections: SessionSummary[] = [];
    if (loaded)
      for (const entry of sessions) {
        if (historyFirst) visible.push(entry);
        else if (!entry.projectId) (grouped(entry) ? sections : visible).push(entry);
      }
    return { visible, sections };
  }, [sessions, loaded, historyFirst, grouped]);
  return {
    context,
    home: { catalog },
    sidebar: {
      catalog,
      activeId,
      activeProjectId:
        activeSession && activeSession.id === activeId
          ? activeSession.projectId
          : sessions.find((entry) => entry.id === activeId)?.projectId,
      knownSessions: sessions,
      onModeChange: setDisplayMode
    },
    groupName: (entry: SessionSummary) => projectNames(entry.projectId),
    historyFirst,
    visible,
    sections,
    title: historyFirst ? interfaceCopy('最近会话') : interfaceCopy('未归入项目'),
    empty: historyFirst ? interfaceCopy('暂无会话') : interfaceCopy('暂无未归入项目的会话')
  };
}
