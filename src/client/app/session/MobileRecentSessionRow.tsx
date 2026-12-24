import { sessionHistory } from '../plugins/sessionHistory';
import { useContext, type MouseEventHandler } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Pin } from 'lucide-react';
import { productStatusPresentation } from '@keeco/components/basic/ProductStatus';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { conciseHomeText, homeExcerpt } from '../desktop/homeOverviewData';
import { mobileSessionTime } from '@keeco/shared/mobileSessionTime';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';
import { MobileSessionListContext, MobileSessionRow } from './MobileSessionList';
import type { SessionActivityState } from './SessionActivityIndicator';
import type { SessionSummary } from './types';
import { NativeAgentBadge } from '@keeco/components/advanced/NativeAgentBadge';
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
  const pinned = useContext(MobileSessionListContext)?.pinned.has(session.id);
  const draft = useSessionDraftPreview(session.id);
  const title = mobileSessionTitle(session);
  const metadata = sessionHistory(session);
  const timestamp = metadata?.timestamp || session.updatedAt;
  const excerpt = homeExcerpt(session.preview);
  const preview =
    draft ||
    (excerpt !== title && excerpt) ||
    projectName ||
    (metadata?.groupName !== title ? metadata?.groupName : undefined);

  return (
    <MobileSessionRow id={session.id} recentTitle={title}>
      <MobileRecentLink
        href={'/session/' + encodeURIComponent(session.id)}
        title={title}
        timestamp={timestamp}
        onClick={onClick}
        externalAgent={session.externalAgent}
        archived={session.lifecycle === 'archived'}
        pinned={pinned}
        draft={Boolean(draft)}
        preview={preview}
        activity={activity}
      />
    </MobileSessionRow>
  );
}

export function MobileRecentLink({
  href,
  title,
  timestamp,
  onClick,
  externalAgent,
  archived,
  pinned,
  draft,
  preview,
  activity,
  readOnly
}: {
  href: string;
  title: string;
  timestamp?: string | undefined;
  onClick: MouseEventHandler<HTMLAnchorElement>;
  externalAgent?: SessionSummary['externalAgent'];
  archived?: boolean;
  pinned?: boolean | undefined;
  draft?: boolean;
  preview?: string | undefined;
  activity?: SessionActivityState | null | undefined;
  readOnly?: boolean;
}) {
  const location = useLocation();
  const time = timestamp && mobileSessionTime(timestamp);
  return (
    <Link
      className="mobile-session-row"
      title={title}
      to={href}
      state={{ sessionReturnTo: location.pathname + location.search }}
      onClick={onClick}
    >
      <span>
        <strong>{title}</strong>
        {externalAgent && <NativeAgentBadge iconOnly fallback="keeco" source={externalAgent} />}
        {archived && <small className="mobile-session-archived">{interfaceCopy('归档')}</small>}
        {pinned && (
          <Pin size={14} strokeWidth={1.8} role="img" aria-label={interfaceCopy('已置顶')} />
        )}
        {timestamp && time && (
          <time dateTime={timestamp} title={formatDateTime(timestamp)}>
            {time}
          </time>
        )}
      </span>
      {(preview || activity || readOnly) && (
        <small>
          {activity && (
            <b data-state={activity}>{productStatusPresentation('task', activity).label}</b>
          )}
          {readOnly && <b>{interfaceCopy('只读')}</b>}
          {draft && <b data-state="draft">{interfaceCopy('草稿')}</b>}
          {preview && <span>{conciseHomeText(preview, 84)}</span>}
        </small>
      )}
    </Link>
  );
}
