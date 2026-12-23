import { Navigate, useSearchParams } from 'react-router-dom';
import { conversionCreatePath, conversionSessionPath } from './conversionRoutes';

/** Compatibility redirect for bookmarks created before purpose-based routing. */
export default function AssetConversionPage() {
  const [params] = useSearchParams();
  const collaborationId = params.get('cid')?.trim();
  return (
    <Navigate
      to={collaborationId ? conversionSessionPath(collaborationId) : conversionCreatePath()}
      replace
    />
  );
}
