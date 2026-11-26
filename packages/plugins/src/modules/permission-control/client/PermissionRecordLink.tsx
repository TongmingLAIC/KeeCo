import { marketDetailOrigin } from '@keeco/components/advanced/market/MarketDetailBack';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Link, useInRouterContext, useLocation } from 'react-router-dom';
import type { ReactNode } from 'react';

export function permissionRecordsPath(sessionId?: string) {
  return sessionId
    ? '/permission-control?session=' + encodeURIComponent(sessionId)
    : '/permission-control';
}

/**
 * Opens the authorization page. Inside the application it carries the page it left,
 * so that page's back control returns exactly there.
 */
export function PermissionRecordLink({ sessionId }: { sessionId?: string }) {
  const inRouter = useInRouterContext();
  const label = interfaceCopy('查看授权记录');
  return inRouter ? (
    <WithOrigin sessionId={sessionId}>{label}</WithOrigin>
  ) : (
    <a href={permissionRecordsPath(sessionId)}>{label}</a>
  );
}

function WithOrigin({
  sessionId,
  children
}: {
  sessionId: string | undefined;
  children: ReactNode;
}) {
  const location = useLocation();
  return (
    <Link to={permissionRecordsPath(sessionId)} state={marketDetailOrigin(location)}>
      {children}
    </Link>
  );
}
