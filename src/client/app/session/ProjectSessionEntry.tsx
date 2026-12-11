import { useEffect, type ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useToolPanel } from '../workspace/ToolPanel';
import { marketPanelRequest } from '../workspace/marketPanel';

export function projectManagementRedirect(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.get('navigation') === 'projects' && !params.has('project')) return '/projects';
  if (!params.get('project') || params.get('compose') === '1') return null;
  // File/repository handoffs still belong to Session and retain their payload.
  if ([...params.keys()].some((key) => !['project', 'tab'].includes(key))) return null;
  if (params.get('tab') === 'overview') params.delete('tab');
  return '/projects?' + params;
}

/** A project deep link the dock panel can honor in place (compose excluded). */
export function projectPanelRequest(
  search: string
): { projectId: string; tab?: string } | null {
  const params = new URLSearchParams(search);
  const project = params.get('project');
  if (!project || params.get('compose') === '1') return null;
  // File/repository handoffs still belong to Session and retain their payload.
  if ([...params.keys()].some((key) => !['project', 'tab'].includes(key))) return null;
  const tab = params.get('tab');
  return { projectId: project, tab: tab && tab !== 'overview' ? tab : undefined };
}

export function ProjectSessionEntry({ children }: { children: ReactNode }) {
  const location = useLocation();
  // Stable action reference only: depending on the whole panel value here
  // would re-run this effect on every panel state change (openProjects sets
  // state, so a value-dependent dependency loops forever).
  const openProjects = useToolPanel()?.openProjects;
  const openMarket = useToolPanel()?.openMarket;
  const request = projectPanelRequest(location.search);
  useEffect(() => {
    if (openProjects && request) openProjects(request.projectId, request.tab);
  }, [openProjects, request?.projectId, request?.tab]);
  // The retired /market surface lands here with ?market=<category> plus its
  // original query; the dock panel's market tab takes over from there.
  const marketRequest = marketPanelRequest(location.search);
  useEffect(() => {
    if (openMarket && marketRequest) openMarket(marketRequest.category, marketRequest.seed);
  }, [openMarket, marketRequest?.category, marketRequest?.seed]);
  // Without the panel host (standalone windows) the legacy /projects redirect
  // still carries the project reference to the management page.
  const redirect = openProjects ? null : projectManagementRedirect(location.search);
  return redirect ? (
    <Navigate to={redirect + location.hash} state={location.state} replace />
  ) : (
    children
  );
}
