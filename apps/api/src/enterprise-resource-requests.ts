import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type {
  EnterpriseRequestResource,
  PendingResourceRequest,
  ResourceRequestItem,
  ResourceRequestPreview
} from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  allowedEnterpriseResources,
  enterpriseResourceKey,
  readResourceIdentity,
  SqlRoleDirectoryStore
} from '@keeco/identity';
import { roleAllows, type SessionMemberRole } from '@keeco/plugins/sessions';
import { pgCoordinatedTransaction, pgTransaction, postgresTransactionEngine } from '@keeco/storage';
import { managementRequestContext, sameOrigin } from './management-credentials.js';
import type { SessionCatalogActor } from './session-catalog.js';
import type { WebPluginAdmission } from './web-plugin-admission.js';

const path = '/api/v1/sessions/:sessionId/enterprise-resource-requests';
const params = z.strictObject({ sessionId: z.uuidv7() });
const text = z
  .string()
  .trim()
  .min(1)
  .refine((s) => !s.includes('\0'));
const id = text.max(512);
const reason = text.max(500);
const target = z.strictObject({ kind: z.enum(['plugin', 'skill', 'mcp', 'agent']), id });
const targets = z.array(target).min(1).max(50);
const resource = z.strictObject({
  kind: z.enum(['Plugin', 'Skill', 'Mcp', 'Agent']),
  resourceId: id,
  binding: id.nullable()
});
const preview = z.strictObject({ targets, pendingIds: z.array(z.uuidv7()).max(50).optional() });
const submit = z.strictObject({
  targets,
  applicantToken: z.string().regex(/^[a-f0-9]{64}$/),
  resources: z.array(resource).min(1).max(50),
  reason
});
export const reviewResourceRequest = z
  .strictObject({
    tenantId: id,
    id: z.uuidv7(),
    decision: z.enum(['approve', 'reject']),
    reason: reason.optional()
  })
  .refine((input) => input.decision === 'approve' || !!input.reason);

type Ref = { kind: EnterpriseRequestResource['kind']; id: string };
type Member = { id: string; tenantId: string };
type Builtins = ReadonlyMap<string, { name: string }>;
type Applicant = [tenantId: string, accountId: string, memberId: string, linkedAt: string];
export interface RequestableResources {
  workspaceId: string;
  plugins: Pick<WebPluginAdmission, 'resolve' | 'check'>;
  requestable(
    actor: SessionCatalogActor,
    targets: readonly z.infer<typeof target>[]
  ): Promise<Ref[]>;
}

export function resourceGrantTransaction<T>(
  pool: Pool,
  tenantId: string,
  write: boolean,
  work: (db: PoolClient) => Promise<T>
) {
  return write
    ? pgCoordinatedTransaction(pool, 'enterprise-resource-grants:' + tenantId, work)
    : pgTransaction(pool, work);
}

async function applicantMembership(
  db: Pool | PoolClient,
  user: Member,
  accountId: string,
  sessionId: string,
  workspaceId: string,
  lock: boolean
) {
  const {
    rows: [member]
  } = await db.query<{
    linked_at_epoch: string;
    id: string;
    policy_revision: string;
    role: SessionMemberRole;
  }>(
    `SELECT a.linked_at_epoch, m.id, m.policy_revision, m.role
     FROM identity_account_memberships a
     JOIN sessions s ON s.tenant_id=a.tenant_id AND s.id=$4 AND s.workspace_id=$5
       AND s.lifecycle='open'
     JOIN session_memberships m ON m.session_id=s.id AND m.tenant_id=s.tenant_id
       AND m.principal_type='human' AND m.principal_id=a.user_id AND m.status='active'
     WHERE a.tenant_id=$1 AND a.account_id=$2 AND a.user_id=$3 AND a.status='linked'
     ${lock ? 'FOR SHARE OF a,s,m' : ''}`,
    [user.tenantId, accountId, user.id, sessionId, workspaceId]
  );
  return member?.linked_at_epoch && roleAllows(member.role, 'resource.bind') ? member : null;
}

async function requestItems(
  db: PoolClient,
  applicant: Applicant,
  refs: Ref[],
  builtins: Builtins
): Promise<{ items: ResourceRequestItem[]; versions: string[] }> {
  if (!refs.length) return { items: [], versions: [] };
  const { rows } = await db.query<
    ResourceRequestItem & {
      decisionId: string | null;
      decisionStatus: string | null;
    }
  >(
    `SELECT w.kind, w.id AS "resourceId", e.binding, COALESCE(w.builtin,e.name) AS name,
       d.id AS "decisionId", d.status AS "decisionStatus",
       CASE WHEN p.id IS NOT NULL THEN
         jsonb_build_object('id',p.id,'status',p.status,'reason',p.reason)
       WHEN d.status='rejected' THEN
         jsonb_build_object('id',d.id,'status',d.status,'reason',d.reason,
           'reviewReason',d.review_reason) END AS request
     FROM unnest($5::text[],$6::text[],$7::text[]) w(kind,id,builtin)
     LEFT JOIN enterprise_grant_resources e ON w.builtin IS NULL AND e.tenant_id=$1
       AND e.kind=w.kind AND e.id=w.id
     LEFT JOIN enterprise_resource_requests p ON p.tenant_id=$1 AND p.subject_account_id=$2
       AND p.subject_id=$3 AND p.subject_linked_at=$4 AND p.status='pending'
       AND p.kind=w.kind AND p.resource_id=w.id AND p.resource_binding IS NOT DISTINCT FROM e.binding
     LEFT JOIN LATERAL (
       SELECT id,status,reason,review_reason FROM enterprise_resource_requests
       WHERE tenant_id=$1 AND subject_account_id=$2 AND subject_id=$3 AND subject_linked_at=$4
         AND kind=w.kind AND resource_id=w.id AND resource_binding IS NOT DISTINCT FROM e.binding
         AND status<>'pending'
       ORDER BY created_at DESC,id DESC LIMIT 1
     ) d ON true
     WHERE w.builtin IS NOT NULL OR e.id IS NOT NULL`,
    [
      ...applicant,
      refs.map((r) => r.kind),
      refs.map((r) => r.id),
      refs.map((r) => (r.kind === 'Plugin' ? (builtins.get(r.id)?.name ?? null) : null))
    ]
  );
  // Pending retries share a version. Only a decision requires a fresh preview.
  const versions: string[] = [];
  const items = rows.map(({ decisionId, decisionStatus, request, ...row }) => {
    versions.push(
      JSON.stringify([row.kind, row.resourceId, row.binding, decisionId, decisionStatus])
    );
    return request ? { ...row, request } : row;
  });
  return { items, versions: versions.sort() };
}

async function approvedRequests(
  db: PoolClient,
  applicant: Applicant,
  pendingIds: string[],
  builtins: Builtins
) {
  type Approved = NonNullable<ResourceRequestPreview['approved']>[number];
  const { rows } = await db.query<Approved & { binding: string | null }>(
    `SELECT r.id, r.kind, r.resource_id AS "resourceId", r.resource_name AS name,
       r.resource_binding AS binding
     FROM enterprise_resource_requests r
     JOIN enterprise_resource_grants g ON g.id=r.grant_id AND g.tenant_id=r.tenant_id
       AND g.kind=r.kind AND g.resource_id=r.resource_id AND g.revoked_at IS NULL
       AND g.resource_binding IS NOT DISTINCT FROM r.resource_binding
     WHERE r.tenant_id=$1 AND r.subject_account_id=$2 AND r.subject_id=$3 AND r.subject_linked_at=$4
       AND r.id=ANY($5::text[]) AND r.status='approved'
       AND (r.resource_binding IS NULL OR EXISTS (
         SELECT FROM enterprise_grant_resources e WHERE e.tenant_id=r.tenant_id AND e.kind=r.kind
           AND e.id=r.resource_id AND e.binding=r.resource_binding
       ))
     FOR SHARE OF g`,
    [...applicant, pendingIds]
  );
  const live = rows.filter(
    (r) => r.binding !== null || (r.kind === 'Plugin' && builtins.has(r.resourceId))
  );
  if (!live.length) return [];
  const refs = live.map(({ kind, resourceId }) => ({ kind, id: resourceId }));
  const [tenantId, accountId] = applicant;
  const granted = await allowedEnterpriseResources(db, accountId, tenantId, refs);
  return live.flatMap(({ binding: _binding, ...row }, i) =>
    granted.has(enterpriseResourceKey(refs[i]!)) ? [row] : []
  );
}

export function registerMemberResourceRequests(
  app: FastifyInstance,
  pool: Pool,
  { workspaceId, plugins, requestable }: RequestableResources,
  builtins: (user: Member) => Builtins
) {
  const handle = async (request: FastifyRequest, reply: FastifyReply) => {
    const parsed = (request.routeOptions.url === path ? submit : preview).safeParse(request.body);
    const scope = params.safeParse(request.params);
    if (!parsed.success || !scope.success)
      return reply.code(400).send({ error: { code: 'invalid_resource_request' } });
    const { data } = parsed;
    const { sessionId } = scope.data;
    const principal = request.sessionPrincipal;
    const proof = principal?.accountAuthentication;
    if (!principal || !proof)
      return reply.code(401).send({ error: { code: 'authentication_required' } });
    const denied = () => reply.code(403).send({ error: { code: 'resource_request_denied' } });
    if (!sameOrigin(request) || managementRequestContext.getStore()?.scope) return denied();
    const { tenantId, id } = principal.user;
    const user = { tenantId, id };
    const initial = await applicantMembership(
      pool,
      user,
      proof.accountId,
      sessionId,
      workspaceId,
      false
    );
    if (!initial) return denied();
    const session = await plugins.resolve(proof, 'sessions');
    let refs: Ref[];
    try {
      refs = await requestable({ tenantId, userId: user.id, authentication: proof }, data.targets);
    } catch (error) {
      if (error instanceof Error && error.message === 'catalog_access_denied') return denied();
      return reply.code(503).send({ error: { code: 'catalog_unavailable' } });
    }
    const unique = [...new Map(refs.map((r) => [enterpriseResourceKey(r), r])).values()];
    if (unique.length > 50)
      return reply.code(400).send({ error: { code: 'resource_request_too_large' } });
    const result = await resourceGrantTransaction(
      pool,
      tenantId,
      'resources' in data,
      async (db) => {
        await plugins.check(db, session, true);
        const actor = await readResourceIdentity(db, { account: proof, user }, true);
        if (
          actor?.accountId !== proof.accountId ||
          !actor.members.some(
            (m) =>
              m.id === user.id &&
              m.tenant_id === tenantId &&
              (m.kind === 'organization' || m.kind === 'team')
          )
        )
          return null;
        const roles = new SqlRoleDirectoryStore(postgresTransactionEngine(db));
        const permissions = await roles.effectivePermissions(tenantId, user.id);
        if (!permissions.includes('workspace.access')) return null;
        const membership = await applicantMembership(
          db,
          user,
          actor.accountId,
          sessionId,
          workspaceId,
          true
        );
        if (
          !membership ||
          membership.linked_at_epoch !== initial.linked_at_epoch ||
          membership.id !== initial.id ||
          membership.policy_revision !== initial.policy_revision
        )
          return null;
        const applicant: Applicant = [
          tenantId,
          actor.accountId,
          user.id,
          membership.linked_at_epoch
        ];
        const catalog = builtins(user);
        const grants = await allowedEnterpriseResources(db, actor.accountId, tenantId, unique);
        const { items, versions } = await requestItems(
          db,
          applicant,
          unique.filter((r) => !grants.has(enterpriseResourceKey(r))),
          catalog
        );
        const applicantToken = createHash('sha256')
          .update(
            JSON.stringify([
              proof.sessionId,
              sessionId,
              membership.id,
              membership.policy_revision,
              ...applicant,
              data.targets.map(({ kind, id }) => JSON.stringify([kind, id])).sort(),
              versions
            ])
          )
          .digest('hex');
        if ('resources' in data && data.applicantToken !== applicantToken) return false;
        if ('resources' in data) {
          const matched = items.filter((item) =>
            data.resources.some(
              (r) =>
                item.kind === r.kind &&
                item.resourceId === r.resourceId &&
                item.binding === r.binding
            )
          );
          if (matched.length !== data.resources.length) return false;
          const selected = matched.filter((row) => row.request?.status !== 'pending');
          if (!selected.length) return true;
          await db.query(
            `INSERT INTO enterprise_resource_requests
            (tenant_id,subject_account_id,subject_id,subject_linked_at,reason,
             id,kind,resource_id,resource_binding,resource_name)
           SELECT $1,$2,$3,$4,$5,id,kind,resource_id,binding,name
           FROM unnest($6::text[],$7::text[],$8::text[],$9::text[],$10::text[])
             s(id,kind,resource_id,binding,name)
           ORDER BY kind,resource_id ON CONFLICT DO NOTHING`,
            [
              ...applicant,
              data.reason,
              selected.map(() => newEntityId()),
              selected.map((r) => r.kind),
              selected.map((r) => r.resourceId),
              selected.map((r) => r.binding),
              selected.map((r) => r.name)
            ]
          );
          return true;
        }
        const approved = data.pendingIds?.length
          ? await approvedRequests(db, applicant, data.pendingIds, catalog)
          : [];
        return {
          tenantId,
          applicantAccountId: actor.accountId,
          applicantToken,
          canManage: permissions.includes('capability.policy.manage'),
          items,
          approved
        } satisfies ResourceRequestPreview;
      }
    );
    if (result === null) return denied();
    if (!result) return reply.code(409).send({ error: { code: 'resource_request_conflict' } });
    return result === true ? { ok: true } : result;
  };
  app.post(path + '/preview', handle);
  app.post(path, handle);
}

type Pending = PendingResourceRequest & {
  binding: string | null;
  accountId: string;
  linkedAt: string;
};
async function pending(db: PoolClient, tenantId: string, builtins: Builtins, requestId?: string) {
  const rows = await db.query<Pending>(
    `SELECT r.id,r.kind,r.resource_id AS "resourceId",r.resource_binding AS binding,
       r.resource_name AS name,r.subject_id AS "subjectId",r.subject_account_id AS "accountId",
       r.subject_linked_at AS "linkedAt", u.display_name AS applicant,r.reason,r.created_at AS "createdAt"
     FROM enterprise_resource_requests r
     JOIN identity_account_memberships m ON m.account_id=r.subject_account_id
       AND m.tenant_id=r.tenant_id AND m.user_id=r.subject_id AND m.status='linked'
       AND m.linked_at_epoch=r.subject_linked_at
     JOIN identity_users u ON u.id=m.user_id AND u.tenant_id=m.tenant_id AND u.status='active'
     JOIN identity_accounts a ON a.id=m.account_id AND a.status='active'
     WHERE r.tenant_id=$1 AND r.status='pending' AND ($2::text IS NULL OR r.id=$2)
       AND (r.resource_binding IS NULL OR EXISTS (
         SELECT FROM enterprise_grant_resources e WHERE e.tenant_id=r.tenant_id AND e.kind=r.kind
           AND e.id=r.resource_id AND e.binding=r.resource_binding
       ))
     ORDER BY r.created_at,r.id ${requestId ? 'FOR UPDATE OF r FOR SHARE OF m,u,a' : ''}`,
    [tenantId, requestId ?? null]
  );
  const live = rows.rows.filter(
    (row) => row.binding !== null || (row.kind === 'Plugin' && builtins.has(row.resourceId))
  );
  const applicants = new Map<string, Pending[]>();
  for (const row of live) {
    const items = applicants.get(row.accountId) ?? [];
    items.push(row);
    applicants.set(row.accountId, items);
  }
  const granted = new Set<string>();
  for (const [accountId, requests] of applicants) {
    const refs = requests.map((row) => ({ kind: row.kind, id: row.resourceId }));
    const allowed = await allowedEnterpriseResources(db, accountId, tenantId, refs);
    for (const row of requests)
      if (allowed.has(enterpriseResourceKey({ kind: row.kind, id: row.resourceId })))
        granted.add(row.id);
  }
  return live.filter((row) => !granted.has(row.id));
}

export async function pendingResourceRequests(
  db: PoolClient,
  tenantId: string,
  builtins: Builtins
) {
  return {
    items: (await pending(db, tenantId, builtins)).map(
      ({ binding: _binding, accountId: _accountId, linkedAt: _linkedAt, ...row }) => row
    )
  };
}

export async function decideResourceRequest(
  db: PoolClient,
  reviewer: string,
  command: z.infer<typeof reviewResourceRequest>,
  builtins: Builtins,
  grant: (row: Pending) => Promise<string | false>
) {
  const [row] = await pending(db, command.tenantId, builtins, command.id);
  if (!row) return false;
  const approve = command.decision === 'approve';
  const grantId = approve ? await grant(row) : null;
  if (grantId === false) return false;
  const result = await db.query(
    `UPDATE enterprise_resource_requests SET status=$3,reviewed_by_account_id=$4,
       reviewed_at=now(),review_reason=$5,grant_id=$6
     WHERE tenant_id=$1 AND id=$2 AND status='pending'`,
    [
      command.tenantId,
      row.id,
      approve ? 'approved' : 'rejected',
      reviewer,
      command.reason ?? null,
      grantId
    ]
  );
  if (result.rowCount !== 1) throw new Error('resource_request_changed');
  return true;
}
