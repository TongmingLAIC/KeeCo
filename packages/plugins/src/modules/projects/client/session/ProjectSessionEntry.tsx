import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';

export function projectManagementRedirect(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.get('navigation') === 'projects' && !params.has('project')) return '/projects';
  if (!params.get('project') || params.get('compose') === '1') return null;
  // File/repository handoffs still belong to Session and retain their payload.
  if ([...params.keys()].some((key) => !['project', 'tab'].includes(key))) return null;
  if (params.get('tab') === 'overview') params.delete('tab');
  return '/projects?' + params;
}

export function ProjectSessionEntry({ children }: { children: ReactNode }) {
  const location = useLocation();
  const redirect = projectManagementRedirect(location.search);
  return redirect ? (
    <Navigate to={redirect + location.hash} state={location.state} replace />
  ) : (
    children
  );
}
