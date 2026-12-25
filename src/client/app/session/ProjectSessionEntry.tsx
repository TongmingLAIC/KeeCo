import { useEffect, type ReactNode } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useWorkspaceMainTabs } from '../workspace/WorkspaceMainTabs';
import { keePanelRequest } from '../workspace/keePanel';
import { marketPanelRequest } from '../workspace/marketPanel';
import { materialsPanelRequest } from '../workspace/materialsPanel';
import { useKeeHomeSession } from './residentHomeSession';

export function projectManagementRedirect(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.get('navigation') === 'projects' && !params.has('project')) return '/projects';
  if (!params.get('project') || params.get('compose') === '1') return null;
  // File/repository handoffs still belong to Session and retain their payload.
  if ([...params.keys()].some((key) => !['project', 'tab'].includes(key))) return null;
  if (params.get('tab') === 'overview') params.delete('tab');
  return '/projects?' + params;
}

/** A project deep link the session window's project details tab honors in place (compose excluded). */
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
  // Stable action reference only: depending on the whole host value here
  // would re-run this effect on every host state change (openProject sets
  // state, so a value-dependent dependency loops forever).
  const openProjects = useWorkspaceMainTabs()?.openProject;
  const openMarket = useWorkspaceMainTabs()?.openMarket;
  const openMaterials = useWorkspaceMainTabs()?.openMaterials;
  const openKee = useWorkspaceMainTabs()?.openKee;
  const request = projectPanelRequest(location.search);
  useEffect(() => {
    if (openProjects && request) openProjects(request.projectId, request.tab);
  }, [openProjects, request?.projectId, request?.tab]);
  // The retired /market surface lands here with ?market=<category> plus its
  // original query; the session window's market main tab takes over from there.
  const marketRequest = marketPanelRequest(location.search);
  useEffect(() => {
    if (openMarket && marketRequest) openMarket(marketRequest.category, marketRequest.seed);
  }, [openMarket, marketRequest?.category, marketRequest?.seed]);
  // The retired /files-family surfaces land here with ?materials=<section>; the
  // session window's materials main tab takes over from there.
  const materialsRequest = materialsPanelRequest(location.search);
  useEffect(() => {
    if (openMaterials && materialsRequest) openMaterials(materialsRequest.section);
  }, [openMaterials, materialsRequest?.section]);
  // The retired /kee surface lands here with ?kee=<view>; the session window's
  // KeeBot main tab takes over from there. That tab is resident to the KeeBot
  // home session window, so a deep link landing on another session steers there
  // first and its host picks the request up.
  const keeRequest = keePanelRequest(location.search);
  const navigate = useNavigate();
  const { sessionId } = useParams<{ sessionId: string }>();
  const keeHomeSessionId = useKeeHomeSession().homeSessionId;
  useEffect(() => {
    if (!openKee || !keeRequest) return;
    openKee(keeRequest.view);
    if (keeHomeSessionId && sessionId !== keeHomeSessionId)
      navigate('/session/' + keeHomeSessionId);
  }, [openKee, keeRequest?.view, keeHomeSessionId, sessionId, navigate]);
  // Without the main-tab host (standalone windows) the legacy /projects redirect
  // still carries the project reference to the management page.
  const redirect = openProjects ? null : projectManagementRedirect(location.search);
  return redirect ? (
    <Navigate to={redirect + location.hash} state={location.state} replace />
  ) : (
    children
  );
}
