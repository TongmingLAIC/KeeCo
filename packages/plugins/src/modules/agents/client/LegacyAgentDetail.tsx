import { Navigate, useLocation } from 'react-router-dom';
import { marketAgentsPath } from '@keeco/shared/menu/marketRoutes';

export default function LegacyAgentDetail() {
  const { search, state } = useLocation();
  return <Navigate to={marketAgentsPath + search} replace state={state} />;
}
