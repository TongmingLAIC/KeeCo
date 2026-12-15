import { formatActivityDateTime, formatFullDateTime } from '@keeco/shared/format';
import { sessionTitle } from './sessionTitle';

export function SessionHistoryLabel({
  session,
  projectName,
  updatedAt
}: {
  session: { title: string; scheduledAt?: string };
  projectName?: string | undefined;
  updatedAt?: string | undefined;
}) {
  return (
    <span className="sess-history-line">
      <span>{sessionTitle(session)}</span>
      {session.scheduledAt && (
        <small>
          <time dateTime={session.scheduledAt} title={formatFullDateTime(session.scheduledAt)}>
            {formatActivityDateTime(session.scheduledAt)}
          </time>
        </small>
      )}
      {projectName && <small>{projectName}</small>}
      {updatedAt && (
        <small aria-hidden title={formatFullDateTime(updatedAt)}>
          <time dateTime={updatedAt}>{formatActivityDateTime(updatedAt)}</time>
        </small>
      )}
    </span>
  );
}
