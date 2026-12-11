import type { Pool } from 'pg';
import type { RunRecord } from '@keeco/agent-runtime';
import type { IdentityAuthentication } from '@keeco/identity';
import {
  permissionDigest,
  permissionSource,
  type CapabilityPermissionPort,
  type PermissionContext
} from './index.js';

/**
 * Resolve the account-authorized resource contexts for one delegated tool call,
 * including the shared-session audience checks. Both knowledge and directory
 * tools use the same boundary: a private resource never reaches another session
 * member, and a shared tenant resource requires every recipient to be active.
 */
export interface AuthorizedContextsRequest {
  readonly pool: Pool;
  readonly permissions: CapabilityPermissionPort;
  readonly run: RunRecord;
  readonly capability: string;
  readonly domain: string;
  /** Domain-owned resource selection, evaluated within the host-authorized set. */
  readonly acceptsContext?: (context: PermissionContext) => boolean;
  readonly args: Record<string, unknown>;
  readonly callId?: string;
  readonly signal?: AbortSignal;
}

export interface AuthorizedContexts {
  readonly source: IdentityAuthentication;
  readonly contexts: readonly PermissionContext[];
  readonly shared: boolean;
  /** Re-check the live authorization scope and session audience after work. */
  revalidate(): Promise<void>;
}

export async function authorizeContexts(
  request: AuthorizedContextsRequest
): Promise<AuthorizedContexts> {
  const { pool, permissions, run, capability, args, callId, signal } = request;
  signal?.throwIfAborted();
  const offer = await permissions.assertCall(run, capability, args, callId);
  const source = permissionSource(run.input.principal!);
  const current = await permissions.contexts(source, capability);
  if (offer.scope.kind !== 'resources') throw new Error('permission_scope_invalid');
  const ids = offer.scope.contextIds;
  let contexts: readonly PermissionContext[] = current.contexts.filter(
    (context) => ids.includes(context.id) && (request.acceptsContext?.(context) ?? true)
  );
  const sessionId = run.input.sessionContext?.sessionId;
  let shared = false;
  let audienceDigest = permissionDigest([]);
  if (sessionId) {
    const members = await pool.query<{ principal_id: string }>(
      "SELECT principal_id FROM session_memberships WHERE session_id=$1 AND status='active' AND principal_type='human' AND principal_id<>$2",
      [sessionId, run.input.principal!.subject.id]
    );
    shared = members.rows.length > 0;
    audienceDigest = permissionDigest(members.rows.map((member) => member.principal_id).sort());
    // A private resource is never disclosed to another session member.
    // Shared resources require every recipient to be an active member.
    if (shared) {
      const allowed: PermissionContext[] = [];
      for (const context of contexts.filter((entry) => entry.kind !== 'personal')) {
        const result = await pool.query<{ id: string }>(
          `SELECT DISTINCT recipient.id FROM identity_users recipient
           JOIN identity_account_memberships rm ON rm.user_id=recipient.id AND rm.status='linked'
           JOIN identity_account_memberships cm ON cm.account_id=rm.account_id AND cm.tenant_id=$1 AND cm.status='linked'
           JOIN identity_users member ON member.id=cm.user_id AND member.status='active'
           JOIN identity_accounts a ON a.id=rm.account_id AND a.status='active'
           WHERE recipient.status='active' AND recipient.id=ANY($2::text[])`,
          [context.tenantId, members.rows.map((member) => member.principal_id)]
        );
        if (result.rowCount === members.rows.length) allowed.push(context);
      }
      contexts = allowed;
    }
  }
  const revalidate = async () => {
    signal?.throwIfAborted();
    const latestOffer = await permissions.assertCall(run, capability, args, callId);
    if (latestOffer.scope.kind !== 'resources') throw new Error('permission_scope_invalid');
    const latestIds = latestOffer.scope.contextIds;
    const latest = await permissions.contexts(source, capability);
    if (
      contexts.some((context) => {
        if (!latestIds.includes(context.id)) return true;
        const next = latest.contexts.find((entry) => entry.id === context.id);
        return (
          !next ||
          next.tenantId !== context.tenantId ||
          !(request.acceptsContext?.(next) ?? true) ||
          (shared && next.kind === 'personal')
        );
      })
    )
      throw new Error('permission_scope_changed');
    if (sessionId) {
      const recipients = await pool.query<{ principal_id: string }>(
        "SELECT principal_id FROM session_memberships WHERE session_id=$1 AND status='active' AND principal_type='human' AND principal_id<>$2",
        [sessionId, run.input.principal!.subject.id]
      );
      if (
        permissionDigest(recipients.rows.map((member) => member.principal_id).sort()) !==
        audienceDigest
      )
        throw new Error('permission_audience_changed');
      for (const context of shared ? contexts : []) {
        const active = await pool.query<{ id: string }>(
          `SELECT DISTINCT recipient.id FROM identity_users recipient
           JOIN identity_account_memberships rm ON rm.user_id=recipient.id AND rm.status='linked'
           JOIN identity_account_memberships cm ON cm.account_id=rm.account_id AND cm.tenant_id=$1 AND cm.status='linked'
           JOIN identity_users member ON member.id=cm.user_id AND member.status='active'
           JOIN identity_accounts a ON a.id=rm.account_id AND a.status='active'
           WHERE recipient.status='active' AND recipient.id=ANY($2::text[])`,
          [context.tenantId, recipients.rows.map((member) => member.principal_id)]
        );
        if (active.rowCount !== recipients.rows.length)
          throw new Error('permission_audience_changed');
      }
    }
  };
  return { source, contexts, shared, revalidate };
}
