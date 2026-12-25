import { assignSessionProject } from '../projectApi';
import type { SessionDirectoryHost } from '@keeco/shared/pluginUI/sessionDirectory';

export const PROJECT_DRAG_TYPE = 'application/x-keeco-project';

export async function moveSessionToProject(
  directory: Pick<SessionDirectoryHost, 'readSession' | 'changed'>,
  sessionId: string,
  projectId: string | null,
  expectedProjectId?: string | null,
  unchangedProjectIds: readonly string[] = []
) {
  const detail = await directory.readSession(sessionId);
  if ((detail.projectId ?? null) === projectId) return;
  if (expectedProjectId !== undefined && (detail.projectId ?? null) !== expectedProjectId) {
    directory.changed(sessionId);
    throw new Error('会话的项目归属已变化，请关闭后重新选择。');
  }
  // Dropping into the same folder group must not move between its underlying projects.
  if (detail.projectId && unchangedProjectIds.includes(detail.projectId)) return;
  await assignSessionProject(sessionId, projectId, detail.revision);
  directory.changed(sessionId);
}
