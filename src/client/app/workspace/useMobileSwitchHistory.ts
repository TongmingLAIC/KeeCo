import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { productSessionIdSchema } from '@keeco/contracts';
import { projectManagementHref } from '@keeco/plugins/projects/client/projectApi';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';
import type { MobileSwitchTarget } from '../session/MobileSessionSwitcher';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { getSessionDetail } from '../session/sessionApi';
import type { SessionSummary } from '../session/types';
import { sessionReturnPath } from '../session/sessionReturnPath';

type Visit =
  { session: string; returnTo?: string | undefined; resolveProject: boolean } | { project: string };

function matches(visit: Visit, session: string | null, project: string | null) {
  return 'session' in visit ? visit.session === session : visit.project === project;
}

export function useMobileSwitchHistory(enabled: boolean) {
  const { pathname, search, state } = useLocation();
  const layout = useSharedSessionLayout();
  const history = layout?.recentHistory;
  const project = pathname === '/projects' ? new URLSearchParams(search).get('project') : null;
  const session = /^\/session\/([^/]+)\/?$/.exec(pathname)?.[1] ?? null;
  const returnTo = sessionReturnPath(state?.sessionReturnTo);
  const resolveProject = state?.mobileSwitchSession === true;
  const [visits, setVisits] = useState<Visit[]>([]);

  useEffect(() => {
    if (!enabled) {
      setVisits((old) => (old.length ? [] : old));
      return;
    }
    const current = session ? { session, returnTo, resolveProject } : project ? { project } : null;
    if (current)
      setVisits((old) => [
        current,
        ...old.filter((v) => !matches(v, session, project)).slice(0, 1)
      ]);
  }, [enabled, session, project, returnTo, resolveProject]);

  // Resolve labels only against the current account's authorized directory.
  const previous = visits.find((v) => !matches(v, session, project));
  const catalog = history?.home?.catalog;
  const projects = catalog?.projects ?? [];
  const activeSession =
    enabled && history?.activeSession?.id === session ? history.activeSession : undefined;
  const activeProjectId =
    project ??
    activeSession?.projectId ??
    history?.sessions.find((row) => row.id === session)?.projectId;
  const previousId = previous && 'session' in previous ? previous.session : undefined;
  const recent = history?.sessions.find((row) => row.id === previousId);
  const missingId =
    enabled &&
    layout?.historyOpen &&
    history &&
    !history.loading &&
    !history.error &&
    !catalog?.error &&
    !recent &&
    productSessionIdSchema.safeParse(previousId).success
      ? previousId
      : undefined;
  const [older, setOlder] = useState<SessionSummary>();
  // A search result can predate the loaded history. Recheck access whenever the drawer opens.
  useEffect(() => {
    setOlder(undefined);
    if (!missingId) return;
    const request = new AbortController();
    void getSessionDetail(missingId, request.signal)
      .then(({ session: row }) => {
        if (
          !request.signal.aborted &&
          row.id === missingId &&
          row.lifecycle !== 'tombstoned' &&
          !row.externalHistoryOnly &&
          !row.remoteAccess
        )
          setOlder(row);
      })
      .catch(() => {});
    return () => request.abort();
  }, [missingId, catalog?.revision]);
  let target: MobileSwitchTarget | undefined;
  if (enabled && previous && !history?.error && !catalog?.error) {
    if ('session' in previous) {
      const row = recent ?? (missingId && older?.id === missingId ? older : undefined);
      if (row)
        target = {
          href: '/session/' + encodeURIComponent(row.id),
          title: mobileSessionTitle(row),
          subtitle: row.projectId
            ? projects.find((p) => p.id === row.projectId)?.name
            : interfaceCopy('未归入项目'),
          state: previous.resolveProject
            ? { mobileSwitchSession: true }
            : { sessionReturnTo: previous.returnTo ?? '/' }
        };
    } else {
      const item = projects.find((p) => p.id === previous.project);
      if (item)
        target = {
          href: projectManagementHref(item.id),
          title: item.name,
          subtitle: interfaceCopy('项目空间')
        };
    }
  }
  return { previous: target, activeProjectId, activeSession };
}
