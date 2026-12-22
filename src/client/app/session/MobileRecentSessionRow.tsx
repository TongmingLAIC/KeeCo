import { useContext, type MouseEventHandler } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Pin } from 'lucide-react';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { conciseHomeText, homeExcerpt } from '../desktop/homeOverviewData';
import { mobileSessionTime } from '../desktop/mobileSessionTime';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';
import { MobileSessionListContext, MobileSessionRow } from './MobileSessionList';
import type { SessionActivityState } from './SessionActivityIndicator';
import type { SessionSummary } from './types';
import { NativeAgentBadge } from '../permissions/NativeAgentBadge';
import { useSessionDraftPreview } from './useSessionDraftPreview';
import './MobileRecentSessionRow.css';

export function MobileRecentSessionRow({
  session,
  onClick,
  projectName,
  activity
}: {
  session: SessionSummary;
  onClick: MouseEventHandler<HTMLAnchorElement>;
  projectName?: string | undefined;
  activity?: SessionActivityState | null | undefined;
}) {
  useInterfaceLanguage();
  const location = useLocation();
  const pinned = useContext(MobileSessionListContext)?.pinned.has(session.id);
  const draft = useSessionDraftPreview(session.id);
  const title = mobileSessionTitle(session);
  const timestamp = session.scheduledAt || session.updatedAt;
  const time = mobileSessionTime(timestamp);
  const excerpt = homeExcerpt(session.preview);
  const preview =
    draft ||
    (excerpt !== title && excerpt) ||
    projectName ||
    (session.scheduledTaskName !== title ? session.scheduledTaskName : undefined);

  return (
    <MobileSessionRow id={session.id} recentTitle={title}>
      <Link
        className="mobile-session-row"
        title={title}
        to={'/session/' + encodeURIComponent(session.id)}
        state={{ sessionReturnTo: location.pathname + location.search }}
        onClick={onClick}
      >
        <span>
          <strong>{title}</strong>
          {session.externalAgent && (
            <NativeAgentBadge iconOnly fallback="keeco" source={session.externalAgent} />
          )}
          {session.lifecycle === 'archived' && (
            <small className="mobile-session-archived">{interfaceCopy('归档')}</small>
          )}
          {pinned && (
            <Pin size={14} strokeWidth={1.8} role="img" aria-label={interfaceCopy('已置顶')} />
          )}
          {time && (
            <time dateTime={timestamp} title={formatDateTime(timestamp)}>
              {time}
            </time>
          )}
        </span>
        {(preview || activity) && (
          <small>
            {activity && (
              <b data-state={activity}>{productStatusPresentation('task', activity).label}</b>
            )}
            {draft && <b data-state="draft">{interfaceCopy('草稿')}</b>}
            {preview && <span>{conciseHomeText(preview, 84)}</span>}
          </small>
        )}
      </Link>
    </MobileSessionRow>
  );
}
