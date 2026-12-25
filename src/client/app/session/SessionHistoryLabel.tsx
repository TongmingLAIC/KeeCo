import { formatDateTime, relativeTimeLabel } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { sessionTitle } from './sessionTitle';

function compactDateTime(full: string, relativeDay: boolean): string {
  if (full.length !== 19) return full;
  if (relativeDay) {
    const day = new Date();
    const today = formatDateTime(day.toISOString()).slice(0, 10);
    day.setDate(day.getDate() - 1);
    const yesterday = formatDateTime(day.toISOString()).slice(0, 10);
    const date = full.slice(0, 10);
    if (date === today) return `${interfaceCopy('今天')} ${full.slice(11, 16)}`;
    if (date === yesterday) return `${interfaceCopy('昨天')} ${full.slice(11, 16)}`;
  }
  return full.slice(full.startsWith(`${new Date().getFullYear()}-`) ? 5 : 0, 16);
}

export function SessionHistoryLabel({
  session,
  projectName,
  timeOnly,
  updatedAt
}: {
  session: { title: string; scheduledAt?: string | undefined };
  projectName?: string | undefined;
  /** The row sits under its task, so the run time alone identifies it. */
  timeOnly?: boolean;
  updatedAt?: string | undefined;
}) {
  const scheduled = session.scheduledAt ? formatDateTime(session.scheduledAt) : undefined;
  const time = scheduled && (
    <time dateTime={session.scheduledAt} title={`${interfaceCopy('计划时间')} ${scheduled}`}>
      {compactDateTime(scheduled, Boolean(timeOnly))}
    </time>
  );
  return (
    <span className="sess-history-line">
      {timeOnly && time ? (
        <span className="sess-history-run">{time}</span>
      ) : (
        <span className="sess-history-title">
          <span>{sessionTitle(session)}</span>
          {time}
        </span>
      )}
      {projectName && <small>{projectName}</small>}
      {updatedAt && (
        <small aria-hidden title={interfaceCopy('更新时间')}>
          {relativeTimeLabel(updatedAt)}
        </small>
      )}
    </span>
  );
}
