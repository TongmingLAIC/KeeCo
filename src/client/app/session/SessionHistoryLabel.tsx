import { sessionHistory, type HistoryEntry } from '../plugins/sessionHistory';
import { formatDateTime, relativeTimeLabel } from '@keeco/shared/dateTime';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { mobileSessionTime } from '@keeco/shared/mobileSessionTime';
import { sessionTitle } from '@keeco/shared/sessionTitle';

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
  updatedAt,
  groupedByDate = false
}: {
  session: HistoryEntry & { title: string };
  projectName?: string | undefined;
  timeOnly?: boolean;
  updatedAt?: string | undefined;
  groupedByDate?: boolean;
}) {
  const mobile = useMobileForm();
  const metadata = sessionHistory(session);
  const formatted = metadata?.timestamp ? formatDateTime(metadata.timestamp) : undefined;
  const time = formatted && (
    <time dateTime={metadata?.timestamp} title={`${metadata?.timeLabel} ${formatted}`}>
      {compactDateTime(formatted, Boolean(timeOnly))}
    </time>
  );
  const updated =
    updatedAt === undefined &&
    !mobile &&
    !formatted &&
    session.updatedAt &&
    mobileSessionTime(session.updatedAt, { groupedByDate });
  return (
    <span className="sess-history-line">
      {timeOnly && time ? (
        <span className="sess-history-run">{time}</span>
      ) : (
        <span className="sess-history-title">
          <span>{sessionTitle(session)}</span>
          {time}
          {updated && (
            /* The link stays named after its session; its tooltip describes the exact time. */
            <time className="sess-history-updated" dateTime={session.updatedAt} aria-hidden>
              {updated}
            </time>
          )}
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
