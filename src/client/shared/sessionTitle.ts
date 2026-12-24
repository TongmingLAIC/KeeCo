import { interfaceCopy } from '@keeco/shared/interfaceCopy';

/** Display the stored title. */
export function sessionTitle(session: { title: string }): string {
  return session.title.trim() || interfaceCopy('未命名会话');
}
