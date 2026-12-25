import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/** Display the stored title. */
export function sessionTitle(session: { title: string }): string {
  return session.title.trim() || interfaceCopy('未命名会话');
}

/** The full title, and the exact update time that tells sessions with one title apart. */
export function sessionTooltip(session: { title: string; updatedAt?: string | undefined }): string {
  if (!session.updatedAt) return sessionTitle(session);
  const time = formatDateTime(session.updatedAt).slice(0, 16);
  return `${sessionTitle(session)}\n${interfaceCopy('更新于 {{v0}}', { v0: time })}`;
}
