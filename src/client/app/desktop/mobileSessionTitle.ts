import { sessionTitle } from '@keeco/shared/sessionTitle';
import type { SessionSummary } from '../session/types';
import { homeExcerpt } from './homeOverviewData';

export function mobileSessionTitle(session: SessionSummary): string {
  const title = session.title.trim();
  if (title && title !== '新的会话') return title;
  return homeExcerpt(session.inputPreview) || sessionTitle(session);
}
