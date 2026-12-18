import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import type { CapabilityPermissions } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import {
  enterpriseResourceKey,
  enterpriseResourceKinds,
  readResourceIdentity,
  SqlRoleDirectoryStore,
  type EnterpriseResourceRef
} from '@keeco/identity';
import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import { postgresTransactionEngine } from '@keeco/storage';
import { bundledPluginMetadata } from './bundled-plugin-metadata.js';
import { managementRequestContext } from './management-credentials.js';
import {
  decideResourceRequest,
  pendingResourceRequests,
  registerMemberResourceRequests,
  resourceGrantTransaction,
  reviewResourceRequest,
  type RequestableResources
} from './enterprise-resource-requests.js';

const path = '/api/v1/enterprise-resource-grants';
const requests = path + '/requests';
const permission = 'capability.policy.manage';
const id = z.string().trim().min(1).max(512);
const target = z.strictObject({ tenantId: id });
const grant = target.extend({
  kind: z.enum(enterpriseResourceKinds),
  resourceId: id,
  binding: id.optional(),
  scope: z.enum(['tenant', 'team', 'user']),
  subjectId: id
});
const revoke = target.extend({ id: z.uuidv7() });

type Member = { id: string; tenantId: string };
type Resource = EnterpriseResourceRef & { name: string; binding?: string };
type Command = z.infer<typeof grant>;

function builtinResources(permissions: CapabilityPermissions, member: Member) {
  const builtins = new Map<string, Resource>();
  for (const tool of permissions.definitionsFor([member])) {
    if (!tool.registered || tool.instances) continue;
    const provider = 'provider' in tool ? tool.provider : undefined;
    if (provider?.kind !== 'builtin') continue;
    const owner = builtinCapabilityOwner(tool.capability);
    if (!owner || owner === 'interactions' || builtins.has(owner)) continue;
    builtins.set(owner, {
      kind: 'Plugin',
      id: owner,
      name: bundledPluginMetadata.get(owner)?.name ?? provider.name
    });
  }
  return builtins;
}

async function catalog(db: PoolClient, tenantId: string, builtins: Map<string, Resource>) {
  const installed = await db.query<Resource>(
    'SELECT kind,id,name,binding FROM enterprise_grant_resources WHERE tenant_id=$1 ORDER BY kind,name,id',
    [tenantId]
  );
  const resources = [...builtins.values(), ...installed.rows];
  const bindings = new Map(resources.map((r) => [enterpriseResourceKey(r), r.binding ?? null]));
  const grants = await db.query<{
    id: string;
    kind: Resource['kind'];
    resourceId: string;
    scope: Command['scope'];
    subjectId: string;
    binding: string | null;
  }>(
    `SELECT g.id,g.kind,g.resource_id AS "resourceId",g.resource_binding AS binding,
      g.scope,g.subject_id AS "subjectId"
     FROM enterprise_resource_grants g WHERE g.tenant_id=$1 AND g.revoked_at IS NULL
       AND (g.scope<>'user' OR EXISTS (
         SELECT FROM identity_account_memberships m WHERE m.user_id=g.subject_id
           AND m.tenant_id=g.tenant_id AND m.account_id=g.subject_account_id
           AND m.status='linked' AND m.linked_at_epoch=g.subject_linked_at))
     ORDER BY g.id`,
    [tenantId]
  );
  return {
    tenantId,
    resources,
    grants: grants.rows.flatMap(({ binding, ...row }) =>
      bindings.get(enterpriseResourceKey({ kind: row.kind, id: row.resourceId })) === binding
        ? [row]
        : []
    )
  };
}

async function createGrant(
  db: PoolClient,
  accountId: string,
  command: Command,
  builtins: Map<string, Resource>,
  applicant?: { accountId: string; linkedAt: string }
) {
  const { tenantId, kind, resourceId, scope, subjectId, binding } = command;
  if (!binding) {
    if (kind !== 'Plugin' || !builtins.has(resourceId)) return false;
  } else if (
    !(
      await db.query(
        'SELECT FROM enterprise_grant_resources WHERE tenant_id=$1 AND kind=$2 AND id=$3 AND binding=$4',
        [tenantId, kind, resourceId, binding]
      )
    ).rowCount
  )
    return false;

  let subject: { account_id: string; linked_at_epoch: string } | undefined;
  if (scope === 'tenant' && subjectId !== tenantId) return false;
  if (
    scope === 'team' &&
    !(
      await db.query(
        "SELECT FROM teams WHERE tenant_id=$1 AND id=$2 AND status='active' AND NOT deleted FOR SHARE",
        [tenantId, subjectId]
      )
    ).rowCount
  )
    return false;
  if (scope === 'user') {
    subject = (
      await db.query<{ account_id: string; linked_at_epoch: string }>(
        `SELECT m.account_id,m.linked_at_epoch FROM identity_account_memberships m
       JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
       JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
       WHERE m.tenant_id=$1 AND m.user_id=$2 AND m.status='linked' FOR SHARE OF m,u,a`,
        [tenantId, subjectId]
      )
    ).rows[0];
    if (
      !subject?.linked_at_epoch ||
      (applicant &&
        (subject.account_id !== applicant.accountId ||
          subject.linked_at_epoch !== applicant.linkedAt))
    )
      return false;
  }

  const values = [
    tenantId,
    kind,
    resourceId,
    scope,
    subjectId,
    binding ?? null,
    subject?.account_id ?? null,
    subject?.linked_at_epoch ?? null,
    accountId
  ];
  // An explicit re-grant after a replacement issues new evidence, never edits
  // the old row into a grant for a different approval or membership.
  await db.query(
    `UPDATE enterprise_resource_grants SET revoked_at=now(),revoked_by_account_id=$9
     WHERE tenant_id=$1 AND kind=$2 AND resource_id=$3 AND scope=$4 AND subject_id=$5
       AND revoked_at IS NULL AND (resource_binding IS DISTINCT FROM $6
         OR subject_account_id IS DISTINCT FROM $7 OR subject_linked_at IS DISTINCT FROM $8)`,
    values
  );
  const created = await db.query<{ id: string }>(
    `INSERT INTO enterprise_resource_grants
       (tenant_id,kind,resource_id,scope,subject_id,resource_binding,subject_account_id,
        subject_linked_at,granted_by_account_id,id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (tenant_id,kind,resource_id,scope,subject_id) WHERE revoked_at IS NULL DO NOTHING RETURNING id`,
    [...values, newEntityId()]
  );
  const grantId = created.rows[0]?.id;
  if (!grantId) return null;
  if (!applicant && kind !== 'Workflow') {
    // A direct grant also resolves the covered applications. Revoking it must not reopen them.
    await db.query(
      `UPDATE enterprise_resource_requests r
       SET status='approved', grant_id=$10, reviewed_at=now(), reviewed_by_account_id=$9
       FROM identity_account_memberships m
       WHERE r.tenant_id=$1 AND r.kind=$2 AND r.resource_id=$3 AND r.status='pending'
         AND r.resource_binding IS NOT DISTINCT FROM $6
         AND m.tenant_id=r.tenant_id AND m.account_id=r.subject_account_id AND m.user_id=r.subject_id
         AND m.status='linked' AND m.linked_at_epoch=r.subject_linked_at AND (
           $4='tenant' OR
           ($4='user' AND m.user_id=$5 AND m.account_id=$7 AND m.linked_at_epoch=$8) OR
           ($4='team' AND EXISTS (
             SELECT FROM team_members tm WHERE tm.team_id=$5 AND tm.user_id=m.user_id FOR SHARE
           ))
         )`,
      [...values, grantId]
    );
  }
  return grantId;
}

export function registerEnterpriseResourceGrantRoutes(
  app: FastifyInstance,
  permissions: CapabilityPermissions,
  canManage: (user: Member, permission: string) => Promise<boolean>,
  requestable?: RequestableResources
) {
  const handle = async (request: FastifyRequest, reply: FastifyReply) => {
    const query = target.safeParse(request.query);
    const review =
      request.routeOptions.url === requests + '/decide'
        ? reviewResourceRequest.safeParse(request.body)
        : null;
    const command =
      request.method === 'GET' || review
        ? null
        : (request.routeOptions.url === path ? grant : revoke).safeParse(request.body);
    if (
      !query.success ||
      (review && (!review.success || review.data.tenantId !== query.data.tenantId)) ||
      (command && (!command.success || command.data.tenantId !== query.data.tenantId))
    )
      return reply.code(400).send({ error: { code: 'invalid_resource_grant_request' } });
    const { tenantId } = query.data;
    const source =
      request.accountPrincipal?.authentication ?? request.sessionPrincipal?.accountAuthentication;
    if (!source) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const scope = managementRequestContext.getStore()?.scope;
    const denied = () => reply.code(403).send({ error: { code: 'resource_grant_denied' } });
    if (!scope || scope.tenantId !== tenantId) return denied();
    const member = { id: scope.userId, tenantId };
    if (!(await canManage(member, permission))) return denied();
    const result = await resourceGrantTransaction(
      permissions.pool,
      tenantId,
      request.method !== 'GET',
      async (db) => {
        const actor = await readResourceIdentity(db, { account: source, user: member }, true);
        if (
          !actor?.accountId ||
          !actor.members.some(
            (m) =>
              m.id === member.id &&
              m.tenant_id === tenantId &&
              (m.kind === 'organization' || m.kind === 'team')
          )
        )
          return null;
        const directory = new SqlRoleDirectoryStore(postgresTransactionEngine(db));
        if (!(await directory.effectivePermissions(tenantId, member.id)).includes(permission))
          return null;
        const data = command?.data;
        if (review) {
          const builtins = builtinResources(permissions, member);
          const accountId = actor.accountId;
          return decideResourceRequest(
            db,
            accountId,
            review.data,
            builtins,
            async (row) =>
              (await createGrant(
                db,
                accountId,
                {
                  tenantId,
                  kind: row.kind,
                  resourceId: row.resourceId,
                  ...(row.binding !== null && { binding: row.binding }),
                  scope: 'user',
                  subjectId: row.subjectId
                },
                builtins,
                row
              )) ?? false
          );
        }
        if (data && 'id' in data) {
          const revoked = await db.query(
            `UPDATE enterprise_resource_grants SET revoked_at=now(),revoked_by_account_id=$3
           WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL`,
            [tenantId, data.id, actor.accountId]
          );
          return revoked.rowCount === 1;
        }
        const builtins = builtinResources(permissions, member);
        if (request.routeOptions.url === requests)
          return pendingResourceRequests(db, tenantId, builtins);
        return data
          ? (await createGrant(db, actor.accountId, data, builtins)) !== false
          : catalog(db, tenantId, builtins);
      }
    );
    if (result === null) return denied();
    if (!result) return reply.code(409).send({ error: { code: 'resource_grant_conflict' } });
    return result === true ? { ok: true } : result;
  };
  app.get(path, handle);
  app.post(path, handle);
  app.post(path + '/revoke', handle);
  if (requestable) {
    registerMemberResourceRequests(app, permissions.pool, requestable, (member) =>
      builtinResources(permissions, member)
    );
    app.get(requests, handle);
    app.post(requests + '/decide', handle);
  }
}
