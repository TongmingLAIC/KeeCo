import { Navigate, useLocation } from 'react-router-dom';

/** Retired overview links lead to plugin settings; decisions stay in their sessions. */
export function LegacyAuthorizationsRedirect() {
  const location = useLocation();
  const waiting = new URLSearchParams(location.search).get('view') === 'waiting';
  return (
    <Navigate
      to={waiting ? '/' : '/settings/capabilities/plugins'}
      state={location.state}
      replace
    />
  );
}
