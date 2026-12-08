import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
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
          <time dateTime={session.scheduledAt} title={interfaceCopy('计划时间')}>
            {formatDateTime(session.scheduledAt)}
          </time>
        </small>
      )}
      {projectName && <small>{projectName}</small>}
      {updatedAt && (
        <small aria-hidden title={interfaceCopy('更新时间')}>
          {updatedAt}
        </small>
      )}
    </span>
  );
}
