import type { Pool } from 'pg';
import type { RunRecord } from '@keeco/agent-runtime';
import { postgresEngine } from '@keeco/storage';
import {
  IdentityAuthorizationService,
  SqlIdentityStore,
  SqlRoleDirectoryStore,
  type IdentityAuthentication
} from '@keeco/identity';
import { permissionSource } from '@keeco/plugin-permissions';

/**
 * Shared support for the workflow-authoring and agent-authoring modules: the
 * trusted actor gate both surfaces apply before touching a draft. It is not a
 * plugin itself and contributes no operations.
 */

/** The identity facts the gate needs; the host's permission service satisfies this. */
export interface AuthoringContextFact {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: string;
}

export interface AuthoringIdentityPort {
  identity(
    source: IdentityAuthentication
  ): Promise<{ readonly contexts: readonly AuthoringContextFact[] }>;
}

export interface AuthoringActor {
  tenantId: string;
  actor: string;
}

export type AuthoringActorGate = (run: RunRecord) => Promise<AuthoringActor>;

/**
 * Resolve the acting tenant/actor and refuse when that authority no longer
 * holds. Re-verifying after the call detects a membership removed mid-request.
 */
export function createAuthoringActorGate(
  pool: Pool,
  permissions: AuthoringIdentityPort
): AuthoringActorGate {
  const authorization = new IdentityAuthorizationService({
    users: new SqlIdentityStore(postgresEngine(pool, { detached: true })),
    directory: new SqlRoleDirectoryStore(postgresEngine(pool, { detached: true })),
    transactor: null,
    audit: null
  });
  return async (run: RunRecord) => {
    const principal = run.input.principal;
    if (principal?.subject.kind !== 'user') throw new Error('authoring_user_required');
    const identity = await permissions.identity(permissionSource(principal));
    const context = identity.contexts.find(
      (c) => c.tenantId === run.tenantId && c.id === principal.subject.id
    );
    if (!context) throw new Error('authoring_context_revoked');
    if (
      context.kind !== 'personal' &&
      !(
        await authorization.authorize({
          subjectId: context.id,
          subjectKind: 'user',
          scope: { kind: 'tenant', tenantId: context.tenantId },
          permission: 'agent.manage'
        })
      ).allowed
    )
      throw new Error('authoring_permission_required');
    if (run.input.sessionContext) {
      const recipients = await pool.query<{ principal_id: string }>(
        "SELECT principal_id FROM session_memberships WHERE session_id=$1 AND status='active' AND principal_type='human' AND principal_id<>$2",
        [run.input.sessionContext.sessionId, principal.subject.id]
      );
      for (const recipient of recipients.rows) {
        if (context.kind === 'personal') throw new Error('authoring_private_resource_audience');
        const target = (await permissions.identity(recipient.principal_id)).contexts.find(
          (c) => c.tenantId === context.tenantId
        );
        if (
          !target ||
          !(
            await authorization.authorize({
              subjectId: target.id,
              subjectKind: 'user',
              scope: { kind: 'tenant', tenantId: context.tenantId },
              permission: 'agent.manage'
            })
          ).allowed
        )
          throw new Error('authoring_resource_audience_denied');
      }
    }
    return { tenantId: context.tenantId, actor: context.id };
  };
}
