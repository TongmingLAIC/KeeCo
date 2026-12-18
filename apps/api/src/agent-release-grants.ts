import { assetLocalization } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  agentCardReleaseSql,
  allowedEnterpriseResources,
  enterpriseResourceKey,
  readResourceIdentity,
  type ResourceAuthentication,
  visibleAgentCardReleaseIds
} from '@keeco/identity';
import type { AgentReleaseRecord, AgentSpec, ReleaseChannel } from '@keeco/plugins/agents';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';

type Actor = {
  tenantId: string;
  userId: string;
  authentication?: ResourceAuthentication | undefined;
};
type Gate = (
  request: FastifyRequest,
  reply: FastifyReply,
  permission: string
) => Promise<Actor | null>;

const visibility = z
  .strictObject({
    scope: z.enum(['private', 'tenant', 'users']),
    userIds: z.array(z.string().min(1)).max(1000)
  })
  .refine((v) => (v.scope === 'users' ? v.userIds.length > 0 : !v.userIds.length));
const settings = z.strictObject({
  visibility,
  displayName: z.string().trim().min(1).max(200).optional(),
  pinned: z.boolean().optional()
});
const changes = settings.partial().extend({
  status: z.enum(['enabled', 'disabled']).optional(),
  releaseId: z.string().min(1).optional()
});
const { releaseJoin, available, visibleToMember } = agentCardReleaseSql;
const releaseFields = `r.id AS "releaseId", r.agent_id AS "agentId", r.revision_id AS "revisionId",
  r.revision_digest AS "revisionDigest", r.channel, r.created_at AS "publishedAt", NOT ${available} AS revoked,
  v.canonical_spec->'metadata' AS metadata, v.canonical_spec->'experience'->'surfaces' AS surfaces,
  v.canonical_spec->'dependencyRequirements' AS dependencies,
  v.canonical_spec->'executionRequirements'->>'deploymentTarget' = 'sandbox' AS sandbox`;

interface ReleaseRow {
  releaseId: string;
  agentId: string;
  revisionId: string;
  revisionDigest: string;
  channel: string;
  publishedAt: Date;
  revoked: boolean;
  metadata: AgentSpec['metadata'];
  surfaces: unknown[] | null;
  dependencies: AgentSpec['dependencyRequirements'] | null;
  sandbox: boolean | null;
}
function releaseView({ revoked, metadata, dependencies, surfaces, sandbox, ...row }: ReleaseRow) {
  return {
    ...row,
    ...assetLocalization(metadata),
    key: metadata.key || row.agentId,
    tags: metadata.tags ?? [],
    surfaces: surfaces ?? [],
    sandbox: sandbox === true,
    plugins: (dependencies ?? []).filter((d) => d.kind === 'plugin').map((d) => d.id),
    status: revoked ? 'revoked' : 'published',
    publishedAt: row.publishedAt.toISOString()
  };
}

const grantFields = `jsonb_build_object('grantId',g.id,'tenantId',g.tenant_id,'agentId',g.grant_key,
  'currentReleaseId',g.config->>'releaseId','ownerUserId',g.config->>'ownerUserId','displayName',g.display_name,
  'status',CASE WHEN NOT g.enabled THEN 'disabled' WHEN NOT EXISTS(SELECT 1 ${releaseJoin} WHERE r.tenant_id=g.tenant_id AND r.id=g.config->>'releaseId' AND ${available}) THEN 'suspended' ELSE 'enabled' END,
  'installationId',(SELECT i.id FROM agent_installations i WHERE i.tenant_id=g.tenant_id AND i.agent_id=g.grant_key AND i.release_id=g.config->>'releaseId' AND i.status='installed'),
  'visibility',g.config->'visibility','pinned',g.config->'pinned','grantedAt',g.created_at,
  'createdAt',g.created_at,'updatedAt',g.updated_at) AS grant`;

async function agentAccess(pool: Pool, actor: Actor, agentIds: string[]) {
  const identity = await readResourceIdentity(pool, {
    user: { tenantId: actor.tenantId, id: actor.userId },
    ...(actor.authentication ? { account: actor.authentication } : {})
  });
  const member = identity?.members.find(
    (m) => m.tenant_id === actor.tenantId && m.id === actor.userId
  );
  if (!member || !identity?.accountId) return null;
  const shared = member.kind === 'organization' || member.kind === 'team';
  const refs = agentIds.map((id) => ({ kind: 'Agent' as const, id }));
  const granted = shared
    ? await allowedEnterpriseResources(pool, identity.accountId, actor.tenantId, refs)
    : null;
  return {
    organization: member.kind === 'organization',
    has: (id: string) => !granted || granted.has(enterpriseResourceKey({ kind: 'Agent', id }))
  };
}

/** A missing execution grant can be disclosed only on a separately visible, live card. */
export async function ungrantedAgentCardReleaseIds(
  pool: Pool,
  actor: Actor,
  releases: readonly AgentReleaseRecord[]
) {
  const store = releases.filter((r) => r.tenantId === actor.tenantId && r.audience === 'store');
  if (!store.length) return new Set<string>();
  const access = await agentAccess(
    pool,
    actor,
    store.map((r) => r.agentId)
  );
  if (!access?.organization) return new Set<string>();
  return visibleAgentCardReleaseIds(
    pool,
    actor,
    store.filter((r) => !access.has(r.agentId))
  );
}

export async function grantedAgentReleaseIds(
  pool: Pool,
  actor: Actor,
  releases: readonly AgentReleaseRecord[]
) {
  if (!releases.length) return new Set<string>();
  const store = releases.filter((r) => r.tenantId === actor.tenantId && r.audience === 'store');
  const access = await agentAccess(
    pool,
    actor,
    store.map((r) => r.agentId)
  );
  if (!access) return new Set<string>();
  const shared = store.filter((r) => access.has(r.agentId));
  const result = access.organization
    ? await visibleAgentCardReleaseIds(pool, actor, shared)
    : new Set(shared.map((r) => r.id));
  for (const release of releases)
    if (
      release.tenantId === actor.tenantId &&
      release.audience === 'personal' &&
      release.createdBy === actor.userId
    )
      result.add(release.id);
  return result;
}

export async function mayUseAgentCardRelease(
  pool: Pool,
  actor: Actor,
  agentId: string,
  releaseId: string
) {
  const access = await agentAccess(pool, actor, [agentId]);
  if (!access?.has(agentId)) return false;
  return (await visibleAgentCardReleaseIds(pool, actor, [{ id: releaseId, agentId }])).has(
    releaseId
  );
}

export async function readAgentGrants(pool: Pool, actor: Actor, self: boolean) {
  const rows = await pool.query<ReleaseRow & { grant: Record<string, unknown> }>(
    `SELECT ${releaseFields}, ${grantFields} ${releaseJoin}
     JOIN agent_center_grants g ON g.tenant_id=r.tenant_id AND g.grant_key=r.agent_id AND g.config->>'releaseId'=r.id
     WHERE r.tenant_id=$1 AND r.audience='store' AND g.provider='native-agent'
       AND (NOT $2 OR (g.enabled AND ${available} AND
        ${visibleToMember}))
     ORDER BY g.display_name,g.id`,
    [actor.tenantId, self, actor.userId]
  );
  const access =
    self && rows.rows.length
      ? await agentAccess(
          pool,
          actor,
          rows.rows.map((r) => r.agentId)
        )
      : null;
  return rows.rows
    .filter((row) => !self || access?.has(row.agentId))
    .map(({ grant, ...release }) => ({ grant, release: releaseView(release) }));
}

export async function readAgentPublicationStatuses(
  pool: Pool,
  tenantId: string,
  agentIds: string[]
) {
  if (!agentIds.length) return new Map();
  const { rows } = await pool.query<{
    agentId: string;
    releaseStatus: ReleaseChannel | 'revoked';
    publishedAt: Date;
  }>(
    `SELECT DISTINCT ON (r.agent_id) r.agent_id AS "agentId",
        CASE WHEN ${available} THEN r.channel ELSE 'revoked' END AS "releaseStatus",
        r.created_at AS "publishedAt"
      ${releaseJoin}
      WHERE r.tenant_id=$1 AND r.agent_id=ANY($2::text[]) AND r.audience='store'
      ORDER BY r.agent_id, ${available} DESC, r.created_at DESC, r.id DESC`,
    [tenantId, agentIds]
  );
  return new Map(
    rows.map(({ agentId, releaseStatus, publishedAt }) => [
      agentId,
      { releaseStatus, publishedAt: publishedAt.toISOString() }
    ])
  );
}

export function registerAgentReleaseGrantRoutes(app: FastifyInstance, pool: Pool, gate: Gate) {
  const root = '/api/v1/agent-center';
  const missing = (reply: FastifyReply) =>
    reply.code(404).send({ error: { code: 'not_found', message: '授权或发布版本不可用。' } });
  const invalid = (reply: FastifyReply) =>
    reply
      .code(400)
      .send({ error: { code: 'invalid_grant', message: '请确认授权范围和企业成员。' } });
  const memberCheck = `NOT EXISTS (SELECT 1 FROM unnest($1::text[]) AS member(id)
    WHERE NOT EXISTS(SELECT 1 FROM identity_users u WHERE u.id=member.id AND u.status='active' AND u.tenant_id=$2))`;
  app.get(root + '/releases', async (req, reply) => {
    const actor = await gate(req, reply, 'agent.manage');
    if (!actor) return reply;
    const rows = await pool.query<ReleaseRow>(
      `SELECT ${releaseFields} ${releaseJoin}
      WHERE r.tenant_id=$1 AND r.audience='store' AND ${available} ORDER BY r.created_at DESC,r.id`,
      [actor.tenantId]
    );
    return { data: rows.rows.map(releaseView) };
  });
  app.get(root + '/grants', async (req, reply) => {
    const actor = await gate(req, reply, 'agent.manage');
    if (!actor) return reply;
    const entries = await readAgentGrants(pool, actor, false);
    if ((req.query as { view?: string }).view === 'releases') return { data: entries };
    // Older callers read provider records which have no release or audience binding.
    const legacy = await pool.query(
      `SELECT id,grant_key AS "grantKey",display_name AS "displayName",provider,enabled,version
      FROM agent_center_grants WHERE tenant_id=$1 AND provider<>'native-agent' ORDER BY display_name`,
      [actor.tenantId]
    );
    return { data: [...entries, ...legacy.rows] };
  });
  app.post(root + '/releases/grants', async (req, reply) => {
    const actor = await gate(req, reply, 'agent.manage');
    if (!actor) return reply;
    const body = settings.safeParse(req.body);
    const { releaseId } = req.query as { releaseId?: string };
    if (!body.success || typeof releaseId !== 'string') return invalid(reply);
    const { visibility, pinned, displayName } = body.data;
    const result = await pool.query(
      `INSERT INTO agent_center_grants AS g
      (id,tenant_id,grant_key,provider,display_name,enabled,config)
      SELECT $3,r.tenant_id,r.agent_id,'native-agent',$4,true,$5::jsonb ${releaseJoin}
      WHERE r.tenant_id=$2 AND r.id=$6 AND r.audience='store' AND ${available} AND ${memberCheck}
      ON CONFLICT(tenant_id,grant_key) DO NOTHING RETURNING ${grantFields}`,
      [
        visibility.userIds,
        actor.tenantId,
        newEntityId(),
        displayName ?? '',
        JSON.stringify({
          releaseId,
          ownerUserId: actor.userId,
          visibility,
          pinned: pinned ?? false
        }),
        releaseId
      ]
    );
    if (!result.rowCount) {
      if (
        !(await pool.query(`SELECT ${memberCheck} AS valid`, [visibility.userIds, actor.tenantId]))
          .rows[0].valid
      )
        return invalid(reply);
      const exists = await pool.query(
        `SELECT 1 ${releaseJoin} WHERE r.tenant_id=$1 AND r.id=$2 AND r.audience='store' AND ${available}`,
        [actor.tenantId, releaseId]
      );
      if (!exists.rowCount) return missing(reply);
      return reply
        .code(409)
        .send({ error: { code: 'grant_exists', message: '此智能体已有授权，请刷新查看。' } });
    }
    return reply.code(201).send(result.rows[0].grant);
  });
  for (const action of ['update', 'upgrade'] as const) {
    app.post(root + '/grants/' + action, async (req, reply) => {
      const actor = await gate(req, reply, 'agent.manage');
      if (!actor) return reply;
      const { grantId } = req.query as { grantId?: string };
      if (typeof grantId !== 'string') {
        const legacy = z
          .object({
            id: z.string().optional(),
            grantKey: z.string().optional(),
            enabled: z.boolean()
          })
          .safeParse(req.body);
        if (action !== 'update' || !legacy.success) return invalid(reply);
        const updated = await pool.query(
          `UPDATE agent_center_grants SET enabled=$3,version=version+1,updated_at=now() WHERE tenant_id=$1 AND id=$2 AND provider<>'native-agent' RETURNING id,enabled,version`,
          [actor.tenantId, legacy.data.id ?? legacy.data.grantKey, legacy.data.enabled]
        );
        return updated.rows[0] ?? missing(reply);
      }
      const body = changes.safeParse(req.body);
      const upgrade = z.strictObject({ releaseId: z.string().min(1) }).safeParse(req.body);
      if (action === 'update' ? !body.success : !upgrade.success) return invalid(reply);
      const { visibility, pinned, status, displayName } = body.data ?? {};
      const releaseId = action === 'upgrade' ? upgrade.data?.releaseId : body.data?.releaseId;
      const result = await pool.query(
        `UPDATE agent_center_grants g SET
        enabled=COALESCE($4,enabled),display_name=COALESCE($5,display_name),config=config || $6::jsonb,
        version=version+1,updated_at=now()
        WHERE g.id=$3 AND tenant_id=$2 AND provider='native-agent' AND ${memberCheck}
        AND ($7::text IS NULL OR EXISTS(SELECT 1 ${releaseJoin} WHERE r.tenant_id=$2 AND r.id=$7 AND
          r.agent_id=g.grant_key AND r.audience='store' AND ${available})) RETURNING ${grantFields}`,
        [
          visibility?.userIds ?? [],
          actor.tenantId,
          grantId,
          status === undefined ? null : status === 'enabled',
          displayName ?? null,
          JSON.stringify({ visibility, pinned, releaseId }),
          releaseId ?? null
        ]
      );
      if (!result.rowCount) return missing(reply);
      return result.rows[0].grant;
    });
  }
}
