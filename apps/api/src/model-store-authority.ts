import type { Pool } from 'pg';
import type { FastifyRequest } from 'fastify';
import type { Principal, AppStoreOwner } from '@keeco/contracts';
import type { AccountParticipationService, AccountAuthentication } from '@keeco/identity';
import type { CatalogActor, ModelSourceAuthor } from '@keeco/model-gateway';
import { CatalogError } from '@keeco/model-gateway';
import type { ModelPublicationAuthority } from '@keeco/plugins/composition/libraries/publication/model';
import { agentAuthoringPrincipal } from './agent-store-publication.js';
import { managementRequestContext } from './management-credentials.js';

export interface ModelRootSourceAuthority extends ModelPublicationAuthority {
  author(request: FastifyRequest, actor: CatalogActor): Promise<ModelSourceAuthor | undefined>;
}
function forbidden(): never {
  throw new CatalogError(
    'modelhub_unauthorized',
    403,
    'Current model authoring authority is required.'
  );
}
export function pgModelStoreAuthority(
  pool: Pool,
  participation: AccountParticipationService,
  permits: (scope: { tenantId: string; userId: string }, permission: string) => Promise<boolean>
): ModelRootSourceAuthority {
  async function current(principal: Principal, owner: AppStoreOwner): Promise<boolean> {
    if (principal.kind !== 'account') return false;
    const scope = principal.scope;
    const linked = await pool.query(
      "SELECT 1 FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3 AND m.status='linked'",
      [principal.accountId, scope.userId, scope.tenantId]
    );
    if (!linked.rowCount) return false;
    if (owner.kind === 'account')
      return (
        owner.id === principal.accountId &&
        participation.ownsResourceCatalog(scope, { personalOnly: true })
      );
    if (owner.kind !== 'enterprise' || owner.id !== scope.tenantId) return false;
    const management = managementRequestContext.getStore()?.scope;
    if (!management || management.tenantId !== owner.id || management.userId !== scope.userId)
      return false;
    const auth: AccountAuthentication = {
      kind: 'account-session',
      accountId: principal.accountId,
      sessionId: principal.proof.sessionId
    };
    try {
      const contexts = await participation.list(auth);
      const target = contexts.contexts.find(
        (c) =>
          c.tenantId === owner.id &&
          c.state === 'active' &&
          (c.kind === 'organization' || c.kind === 'team')
      );
      if (!target) return false;
      const actual = await participation.resolve(auth, target.id);
      return (
        actual.accountId === principal.accountId &&
        actual.userId === scope.userId &&
        actual.tenantId === scope.tenantId &&
        (await permits(scope, 'model.manage'))
      );
    } catch {
      return false;
    }
  }
  return {
    async author(request, actor) {
      const principal = agentAuthoringPrincipal(request);
      if (
        !principal ||
        principal.kind !== 'account' ||
        principal.scope.tenantId !== actor.tenantId ||
        principal.scope.userId !== actor.userId
      )
        forbidden();
      const query = request.query as { enterpriseId?: unknown };
      const soleOwner = await participation.ownsResourceCatalog(principal.scope, {
        personalOnly: true
      });
      const directory = (
        await pool.query("SELECT kind FROM identity_tenants WHERE id=$1 AND status='active'", [
          actor.tenantId
        ])
      ).rows[0];
      const enterprise = directory?.kind === 'organization' || directory?.kind === 'team';
      if (
        query.enterpriseId !== undefined &&
        (query.enterpriseId !== actor.tenantId ||
          actor.managementScope !== 'platform' ||
          !enterprise)
      )
        forbidden();
      if (actor.managementScope === 'platform' && !(await permits(principal.scope, 'model.manage')))
        forbidden();
      if (!soleOwner && (actor.managementScope !== 'platform' || !enterprise)) {
        // Explicit unproven branch: preserve existing scoped CRUD without assigning a store owner.
        const linked = await pool.query(
          "SELECT 1 FROM identity_account_memberships m JOIN identity_accounts a ON a.id=m.account_id AND a.status='active' JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active' WHERE m.account_id=$1 AND m.user_id=$2 AND m.tenant_id=$3 AND m.status='linked'",
          [principal.accountId, actor.userId, actor.tenantId]
        );
        if (query.enterpriseId !== undefined || !directory || !linked.rowCount) forbidden();
        return undefined;
      }
      const owner: AppStoreOwner = soleOwner
        ? { kind: 'account', id: principal.accountId }
        : { kind: 'enterprise', id: actor.tenantId };
      if (!(await current(principal, owner))) forbidden();
      return {
        owner,
        author: { kind: 'account', id: principal.accountId },
        scope: principal.scope
      };
    },
    async authorize(principal, tenantId, modelId, owner) {
      if (
        principal.kind !== 'account' ||
        principal.scope.tenantId !== tenantId ||
        !(await current(principal, owner))
      )
        return false;
      const model = (
        await pool.query('SELECT owner_user_id FROM models WHERE tenant_id=$1 AND id=$2', [
          tenantId,
          modelId
        ])
      ).rows[0];
      if (!model) return false;
      return model.owner_user_id === null
        ? permits(principal.scope, 'model.manage')
        : model.owner_user_id === principal.scope.userId;
    },
    async ownerAvailable(owner, tenantId) {
      if (owner.kind === 'enterprise')
        return (
          owner.id === tenantId &&
          Boolean(
            (
              await pool.query(
                "SELECT 1 FROM identity_tenants WHERE id=$1 AND status='active' AND kind IN ('organization','team')",
                [owner.id]
              )
            ).rowCount
          )
        );
      if (owner.kind !== 'account') return false;
      return Boolean(
        (
          await pool.query(
            "SELECT 1 FROM identity_accounts a JOIN identity_users u ON u.id=a.owner_user_id AND u.status='active' JOIN identity_account_memberships m ON m.account_id=a.id AND m.user_id=u.id AND m.status='linked' WHERE a.id=$1 AND a.status='active' AND u.tenant_id=$2",
            [owner.id, tenantId]
          )
        ).rowCount
      );
    }
  };
}
export function localModelStoreAuthority(
  actor: () => Promise<{ ownerId: string; userId: string; tenantId: string } | null>
): ModelRootSourceAuthority {
  async function current(principal: Principal, owner: AppStoreOwner) {
    const live = await actor();
    return (
      !!live &&
      principal.kind === 'local-owner' &&
      owner.kind === 'local-owner' &&
      owner.id === live.ownerId &&
      principal.ownerId === live.ownerId &&
      principal.scope.tenantId === live.tenantId &&
      principal.scope.userId === live.userId
    );
  }
  return {
    async author(request, who) {
      const management = managementRequestContext.getStore()?.scope;
      if (
        (request.query as { enterpriseId?: unknown }).enterpriseId !== undefined ||
        (who.managementScope === 'platform' &&
          (!who.admin ||
            !management ||
            management.userId !== who.userId ||
            (management.tenantId !== '' && management.tenantId !== who.tenantId)))
      )
        forbidden();
      const principal = agentAuthoringPrincipal(request);
      if (
        !principal ||
        principal.kind !== 'local-owner' ||
        principal.scope.userId !== who.userId ||
        principal.scope.tenantId !== who.tenantId
      )
        forbidden();
      const owner = { kind: 'local-owner' as const, id: principal.ownerId };
      if (!(await current(principal, owner))) forbidden();
      return { owner, author: owner, scope: principal.scope };
    },
    async authorize(principal, tenantId, _modelId, owner) {
      return (
        (principal.kind === 'account' || principal.kind === 'local-owner') &&
        principal.scope.tenantId === tenantId &&
        current(principal, owner)
      );
    },
    async ownerAvailable(owner, tenantId) {
      const live = await actor();
      return (
        !!live &&
        owner.kind === 'local-owner' &&
        owner.id === live.ownerId &&
        tenantId === live.tenantId
      );
    }
  };
}
