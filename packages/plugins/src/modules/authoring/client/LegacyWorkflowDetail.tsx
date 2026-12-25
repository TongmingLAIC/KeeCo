import { Navigate, useLocation } from 'react-router-dom';
import { marketWorkflowEditorPath, marketWorkflowsPath } from '@keeco/shared/menu/marketRoutes';

export default function LegacyWorkflowDetail() {
  const { search, state } = useLocation();
  const params = new URLSearchParams(search);
  const id = params.get('id');
  const target =
    !params.has('plugin') && id
      ? marketWorkflowEditorPath + '?' + new URLSearchParams({ id })
      : marketWorkflowsPath + search;
  return <Navigate to={target} replace state={state} />;
}
