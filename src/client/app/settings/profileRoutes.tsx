import { lazy } from 'react';
import { Navigate, useLocation, type RouteObject } from 'react-router-dom';
import { SettingsProfileLayout } from './SettingsCenter';

const ProfilePage = lazy(() => import('../pages/ProfilePage'));

function ProfileRedirect({ to }: { to: string }) {
  const { search, state } = useLocation();
  return <Navigate to={to === '/settings/models' ? to + search : to} state={state} replace />;
}

export const profileRoutes: RouteObject[] = [
  {
    path: '/profile',
    element: <SettingsProfileLayout />,
    children: [
      { index: true, element: <ProfilePage /> },
      { path: 'downloads', element: <ProfileRedirect to="/settings?section=about" /> },
      { path: 'token', element: <ProfilePage /> },
      { path: 'billing', element: <ProfilePage /> },
      { path: 'model-access', element: <ProfileRedirect to="/settings/models" /> },
      { path: 'memory', element: <Navigate to="/memory/personal" replace /> },
      { path: 'materials', element: <Navigate to="/memory/personal" replace /> },
      { path: 'experiences', element: <Navigate to="/memory/personal" replace /> },
      { path: 'api-keys', element: <ProfilePage /> },
      { path: 'card', element: <ProfileRedirect to="/profile" /> },
      { path: 'insights', element: <ProfilePage /> },
      { path: 'devices', element: <ProfilePage /> },
      { path: 'connections', element: <ProfileRedirect to="/settings/capabilities/plugins" /> },
      { path: 'delegations', element: <ProfileRedirect to="/profile" /> },
      { path: 'exit', element: <ProfileRedirect to="/profile" /> }
    ]
  }
];
