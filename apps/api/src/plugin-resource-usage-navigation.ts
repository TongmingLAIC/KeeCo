import { readingPositionOf, type SessionStore } from '@keeco/session';
import type { SqliteDatabase } from '@keeco/storage';
import type { SessionApplicationGuard } from './session-application-policy.js';

/** A historical usage record grants no present-day Session reading rights. */
export function resourceUsageNavigation(options: {
  db: SqliteDatabase;
  sessions: SessionStore;
  application(): SessionApplicationGuard | undefined;
  currentOwner(): Promise<{ ownerId: string; tenantId: string; userId: string } | null>;
}) {
  return async (
    owner: { ownerId: string; tenantId: string; userId: string },
    sessionId: string
  ) => {
    const application = options.application();
    if (!application) return null;
    try {
      return await options.db.withReadConsumerGuard(() =>
        application.withPermissions(owner, ['sessions.read'], async () => {
          const current = await options.currentOwner();
          if (
            !current ||
            current.ownerId !== owner.ownerId ||
            current.tenantId !== owner.tenantId ||
            current.userId !== owner.userId
          )
            return null;
          const session = await options.sessions.getSession(owner, sessionId);
          const members = await options.sessions.listMemberships(owner, sessionId);
          if (
            !session ||
            session.lifecycle === 'tombstoned' ||
            !readingPositionOf(session, members, 'human', owner.userId)
          )
            return null;
          // Retain exact original access facts through the outer read interval.
          const guards = [
            {
              sql: 'SELECT 1 FROM sessions WHERE id=? AND tenant_id=? AND lifecycle!=?',
              params: [sessionId, owner.tenantId, 'tombstoned'],
              expectRows: 1
            },
            {
              sql: "SELECT 1 FROM session_memberships WHERE session_id=? AND tenant_id=? AND principal_type='human' AND principal_id=? AND status='active'",
              params: [sessionId, owner.tenantId, owner.userId],
              expectRows: 1
            }
          ];
          return options.db.withCommitGuard(guards, async () => {
            await options.db.query('SELECT 1');
            return { sessionId, path: `/session/${encodeURIComponent(sessionId)}` };
          });
        })
      );
    } catch {
      // Navigation is optional. Failure never fabricates a link or hides the
      // independently authorized historical ledger record.
      return null;
    }
  };
}
