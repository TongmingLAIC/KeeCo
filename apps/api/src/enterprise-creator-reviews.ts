import {
  readResourceIdentity,
  type DeviceAuthorizationPort,
  type DeviceResourceAuthentication
} from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { AgentPlatformError, type AgentLifecycleService } from '@keeco/agent-platform';
import { exportCommunitySkill, hubCompatibilitySchema, SkillError } from '@keeco/skills';
import {
  assetLocalization,
  linkeePublicationStatementVersion,
  localizedAsset
} from '@keeco/contracts';
import {
  CommunityError,
  type LinkeeCommunity
} from '@keeco/plugins/composition/libraries/community/client';
import { StandardPluginError } from '@keeco/plugin-platform';
import { pgCoordinatedTransaction } from '@keeco/storage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { agentAuthoringPrincipal } from './agent-store-publication.js';
import {
  captureReview,
  CreatorReviewError,
  creatorReviewKind,
  creatorReviewId as idSchema,
  creatorReviewWorkId as workIdSchema,
  creatorReviewQuery,
  type CapturedReview,
  prepareAgentDraft,
  preparePlugin,
  previewPluginFile,
  publishSkill,
  standardActor,
  type Actor,
  type ReviewAssets,
  type ReviewKind,
  type ReviewSnapshot
} from './enterprise-creator-review-assets.js';
import {
  creatorReviewDevicePath,
  creatorReviewDeviceList,
  creatorReviewDeviceSubmit,
  creatorReviewTransferLimit,
  desktopReviewSource,
  deviceTransferDigest,
  stageDesktopReview
} from './creator-review-device-transfer.js';
import { managementRequestContext, sameOrigin } from './management-credentials.js';

const employeePath = '/api/self/v1/creator-reviews';
const adminPath = '/api/v1/agent-center/creator-reviews';
const permission: Record<ReviewKind, string> = {
  agent: 'agent.manage',
  skill: 'workspace.content.manage',
  plugin: 'plugin.manage'
};
// Review commands call resource owners that may open their own transactions.
const reviewCommandLock = 'enterprise-creator-review-commands';
const reasonSchema = z.string().trim().min(1).max(2000);
const pageSchema = z.object({ beforeId: idSchema.optional() });
const adminQuery = pageSchema.extend({ tenantId: z.string().min(1), kind: creatorReviewKind });
const commands = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve') }),
  z.object({ action: z.literal('return'), reason: reasonSchema }),
  z.object({ action: z.literal('publish') }),
  z.object({
    action: z.literal('approve-code'),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/)
  }),
  z.object({ action: z.literal('withdraw'), reason: reasonSchema })
]);

type Database = Pool | PoolClient;
interface ReviewRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  source_tenant_id: string;
  submitted_by: string;
  submitter_name: string | null;
  kind: ReviewKind;
  work_id: string;
  title: string;
  source_version: string;
  snapshot: ReviewSnapshot & { deviceDigest?: string };
  decision: 'pending' | 'returned' | 'approved';
  reason: string;
  reviewed_at: Date | null;
  created_at: Date;
  target_id: string | null;
  target_draft_version: string | null;
  target_revision_id: string | null;
}
type Delivery =
  'awaiting_publish' | 'published' | 'withdrawn' | 'superseded' | 'not_ready' | 'withdraw_pending';

const reviewRead = `SELECT r.*, t.name AS tenant_name, u.display_name AS submitter_name
  FROM enterprise_creator_reviews r JOIN identity_tenants t ON t.id=r.tenant_id
  LEFT JOIN identity_users u ON u.id=r.submitted_by AND u.tenant_id=r.tenant_id`;

async function previousReview(db: Database, row: ReviewRow, prepared: boolean) {
  const {
    rows: [previous]
  } = await db.query<ReviewRow>(
    `SELECT * FROM enterprise_creator_reviews
      WHERE tenant_id=$1 AND source_tenant_id=$2 AND kind=$3 AND work_id=$4 AND id<$5
        AND (CASE WHEN $6 THEN target_id IS NOT NULL OR target_revision_id IS NOT NULL
          ELSE decision='approved' AND target_id IS NOT NULL END)
      ORDER BY id DESC LIMIT 1`,
    [row.tenant_id, row.source_tenant_id, row.kind, row.work_id, row.id, prepared]
  );
  return previous;
}

async function readAgentReviewReleases(db: Database, row: ReviewRow) {
  return (
    await db.query<{ id: string; revoked: boolean }>(
      `SELECT DISTINCT l.id, (x.id IS NOT NULL) AS revoked
       FROM agent_releases l
       JOIN agent_revisions v ON v.tenant_id=l.tenant_id AND v.id=l.revision_id
       JOIN agent_candidates c ON c.tenant_id=v.tenant_id AND c.id=v.candidate_id
       LEFT JOIN agent_release_revocations x ON x.release_id=l.id AND x.tenant_id=l.tenant_id
       WHERE l.tenant_id=$1 AND l.agent_id=$2 AND l.audience='store'
         AND (c.source_evidence->>'draftVersion')::bigint >= $3
         AND NOT EXISTS (
           SELECT 1 FROM enterprise_creator_reviews newer
           WHERE newer.tenant_id=l.tenant_id AND newer.kind='agent'
             AND newer.target_id=l.agent_id
             AND newer.target_draft_version>$3 AND newer.target_draft_version<=(c.source_evidence->>'draftVersion')::bigint
         )`,
      [row.tenant_id, row.target_id, row.target_draft_version]
    )
  ).rows;
}

async function delivery(db: Database, row: ReviewRow): Promise<Delivery> {
  if (row.kind === 'agent' && row.target_draft_version) {
    const releases = await readAgentReviewReleases(db, row);
    if (releases.some((release) => !release.revoked)) {
      const newer = await db.query(
        `SELECT 1 FROM enterprise_creator_reviews n JOIN agent_releases l
           ON l.tenant_id=n.tenant_id AND l.agent_id=n.target_id AND l.audience='store'
           JOIN agent_revisions v ON v.tenant_id=l.tenant_id AND v.id=l.revision_id
           JOIN agent_candidates c ON c.tenant_id=v.tenant_id AND c.id=v.candidate_id
           LEFT JOIN agent_release_revocations x ON x.tenant_id=l.tenant_id AND x.release_id=l.id
           WHERE n.tenant_id=$1 AND n.kind='agent' AND n.target_id=$2 AND n.id>$3
             AND n.decision='approved' AND x.id IS NULL
             AND (c.source_evidence->>'draftVersion')::bigint >= n.target_draft_version LIMIT 1`,
        [row.tenant_id, row.target_id, row.id]
      );
      return newer.rowCount ? 'superseded' : 'published';
    }
    if (releases.length) return 'withdrawn';
  }
  if (row.kind === 'skill' && row.target_revision_id) {
    const {
      rows: [revision]
    } = await db.query<{ revoked: boolean; status: string; head: string }>(
      `SELECT r.revoked, s.status, s.latest_revision_id AS head
         FROM skill_revisions r JOIN skills s ON s.tenant_id=r.tenant_id AND s.id=r.skill_id
         WHERE r.tenant_id=$1 AND r.id=$2`,
      [row.tenant_id, row.target_revision_id]
    );
    if (revision?.revoked || revision?.status === 'archived') return 'withdrawn';
    if (revision) return revision.head === row.target_revision_id ? 'published' : 'superseded';
  }
  if (row.kind === 'plugin' && row.target_id) {
    const {
      rows: [installation]
    } = await db.query<{
      package_id: string;
      desired_state: string;
      observed_state: string;
    }>(
      `SELECT package_id, desired_state, observed_state FROM plugin_installations
         WHERE tenant_id=$1 AND id=$2 AND scope_kind='tenant'`,
      [row.tenant_id, row.target_id]
    );
    if (!installation) return 'not_ready';
    if (installation.package_id !== row.target_revision_id) return 'superseded';
    if (installation.observed_state === 'tombstoned') return 'withdrawn';
    if (installation.desired_state === 'uninstalled') return 'withdraw_pending';
    if (installation.desired_state === 'enabled') {
      if (installation.observed_state === 'active') return 'published';
      return 'not_ready';
    }
    if (installation.observed_state === 'releasing' || installation.observed_state === 'failed')
      return 'withdraw_pending';
    return 'withdrawn';
  }
  return 'awaiting_publish';
}

async function view(db: Database, row: ReviewRow) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    submittedBy: row.submitter_name ?? row.submitted_by,
    kind: row.kind,
    workId: row.work_id,
    title: row.title,
    sourceVersion: row.source_version,
    decision: row.decision,
    delivery: row.decision === 'approved' ? await delivery(db, row) : null,
    reason: row.reason,
    submittedAt: row.created_at.toISOString(),
    reviewedAt: row.reviewed_at?.toISOString() ?? null,
    targetId: row.target_id
  };
}

interface ReviewOptions extends ReviewAssets {
  pool: Pool;
  databaseSchema: string;
  devices?: Pick<DeviceAuthorizationPort, 'resolveDevicePrincipal'>;
  authorize: (actor: Actor, code: string) => Promise<boolean>;
  lifecycle: AgentLifecycleService;
  community?: () => LinkeeCommunity | undefined;
  skillArtifacts?: Parameters<typeof exportCommunitySkill>[0]['artifacts'];
}

export function registerEnterpriseCreatorReviews(app: FastifyInstance, options: ReviewOptions) {
  const { pool } = options;
  const activeEnterprises = async (members: Actor[]) => {
    if (!members.length) return [];
    const { rows } = await pool.query<{ id: string; name: string }>(
      `SELECT id, name FROM identity_tenants
         WHERE id=ANY($1::text[]) AND kind='organization' AND status='active' ORDER BY name, id`,
      [members.map((member) => member.tenantId)]
    );
    const eligible = await Promise.all(
      rows.map(async (tenant) => {
        const actor = members.find((member) => member.tenantId === tenant.id)!;
        return (await options.authorize(actor, 'workspace.access')) ? { ...tenant, actor } : null;
      })
    );
    return eligible.filter((member) => member !== null);
  };

  const managementActor = async (request: FastifyRequest, tenantId: string, kind: ReviewKind) => {
    const scope = managementRequestContext.getStore()?.scope;
    const principal = request.sessionPrincipal?.user;
    if (!scope || scope.tenantId !== tenantId || !principal || scope.userId !== principal.id)
      throw new CreatorReviewError(403, '请从对应企业的管理端打开审核。');
    const actor = { tenantId, userId: principal.id };
    const target = await pool.query(
      "SELECT 1 FROM identity_tenants WHERE id=$1 AND kind='organization' AND status='active'",
      [tenantId]
    );
    if (!target.rowCount || !(await options.authorize(actor, permission[kind])))
      throw new CreatorReviewError(403, '当前身份没有此作品类型的审核权限。');
    return actor;
  };

  const detail = async (db: Database, tenantId: string, id: string, kind: ReviewKind) => {
    const {
      rows: [row]
    } = await db.query<ReviewRow>(reviewRead + ' WHERE r.tenant_id=$1 AND r.id=$2 AND r.kind=$3', [
      tenantId,
      id,
      kind
    ]);
    if (!row) throw new CreatorReviewError(404, '找不到这条审核记录。');
    return row;
  };

  const handle =
    (run: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>, device = false) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        if (!device && request.method !== 'GET' && !sameOrigin(request))
          throw new CreatorReviewError(403, '请在当前 KeeCo 页面提交操作。');
        return await run(request, reply);
      } catch (error) {
        const status =
          error instanceof CreatorReviewError || error instanceof CommunityError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : error instanceof StandardPluginError
                ? error.code === 'unauthorized'
                  ? 403
                  : 409
                : error instanceof SkillError || error instanceof AgentPlatformError
                  ? error.code.endsWith('_not_found')
                    ? 404
                    : 409
                  : null;
        if (status === null) throw error;
        const message =
          error instanceof z.ZodError ? '审核请求参数有误。' : (error as Error).message;
        return reply.code(status).send({ error: { code: 'enterprise_creator_review', message } });
      }
    };

  const employeeList = async (
    enterprises: Awaited<ReturnType<typeof activeEnterprises>>,
    query: z.infer<typeof creatorReviewQuery>,
    sourceTenantId?: string
  ) => {
    const targets = enterprises.map(({ id, name }) => ({ id, name }));
    if (!targets.length) return { targets, reviews: [], nextCursor: null };
    const { rows } = await pool.query<ReviewRow>(
      reviewRead +
        ` JOIN unnest($1::text[], $2::text[]) a(tenant_id, user_id)
        ON a.tenant_id=r.tenant_id AND a.user_id=r.submitted_by
        WHERE ($3::text IS NULL OR r.kind=$3) AND ($4::text IS NULL OR r.work_id=$4)
          AND ($5::text IS NULL OR r.id<$5) AND ($6::text IS NULL OR r.source_tenant_id=$6)
        ORDER BY r.id DESC LIMIT 51`,
      [
        enterprises.map((tenant) => tenant.id),
        enterprises.map(({ actor }) => actor.userId),
        query.kind ?? null,
        query.workId ?? null,
        query.beforeId ?? null,
        sourceTenantId ?? null
      ]
    );
    return {
      targets,
      reviews: await Promise.all(rows.slice(0, 50).map((row) => view(pool, row))),
      nextCursor: rows.length > 50 ? rows[49]!.id : null
    };
  };

  const submit = (input: {
    actor: Actor;
    sourceTenantId: string;
    kind: ReviewKind;
    workId: string;
    version: string;
    capture: () => Promise<CapturedReview>;
    deviceDigest?: string;
    authorizeCommit?: (db: PoolClient) => Promise<void>;
  }) =>
    pgCoordinatedTransaction(pool, options.databaseSchema + ':' + reviewCommandLock, async (db) => {
      const { actor, sourceTenantId, kind, workId, version, deviceDigest } = input;
      const {
        rows: [latest]
      } = await db.query<ReviewRow>(
        reviewRead +
          ` WHERE r.tenant_id=$1 AND r.source_tenant_id=$2 AND r.kind=$3 AND r.work_id=$4
          ORDER BY r.id DESC LIMIT 1`,
        [actor.tenantId, sourceTenantId, kind, workId]
      );
      if (latest && latest.submitted_by !== actor.userId)
        throw new CreatorReviewError(403, '当前身份与原投稿人不一致。');
      if (latest?.decision === 'pending') {
        if (latest.source_version === version && latest.snapshot.deviceDigest === deviceDigest) {
          await input.authorizeCommit?.(db);
          return { created: false, review: await view(db, latest) };
        }
        throw new CreatorReviewError(409, '上一版本仍在审核，请等待企业处理。');
      }
      const current = latest?.decision === 'approved' ? await delivery(db, latest) : null;
      if (
        current === 'awaiting_publish' ||
        current === 'not_ready' ||
        current === 'withdraw_pending'
      )
        throw new CreatorReviewError(409, '上一版本仍在企业处理中，请稍后重试。');
      if (latest && Number(version) <= Number(latest.source_version))
        throw new CreatorReviewError(409, '请修改并保存一个更新的作品版本，再提交审核。');
      const captured = await input.capture();
      if (captured.workId !== workId || captured.version !== version)
        throw new CreatorReviewError(409, '送审内容与作品版本不一致。');
      await input.authorizeCommit?.(db);
      const id = newEntityId();
      await db.query(
        `INSERT INTO enterprise_creator_reviews
          (id, tenant_id, submitted_by, source_tenant_id, kind, work_id, source_version, title, snapshot)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          actor.tenantId,
          actor.userId,
          sourceTenantId,
          kind,
          workId,
          version,
          captured.title,
          { ...captured.snapshot, ...(deviceDigest ? { deviceDigest } : {}) }
        ]
      );
      await audit(
        db,
        actor,
        id,
        'submit',
        deviceDigest ? { source: 'desktop', digest: deviceDigest } : {}
      );
      return { created: true, review: await view(db, await detail(db, actor.tenantId, id, kind)) };
    });

  app.get(
    employeePath,
    handle(async (request) => {
      if (!request.sessionPrincipal) throw new CreatorReviewError(401, '请先登录。');
      return employeeList(
        await activeEnterprises(request.resourceActors ?? []),
        creatorReviewQuery.parse(request.query),
        request.sessionPrincipal.user.tenantId
      );
    })
  );
  app.post(
    employeePath,
    handle(async (request, reply) => {
      const body = z
        .strictObject({ tenantId: workIdSchema, kind: creatorReviewKind, sourceId: idSchema })
        .parse(request.body);
      const source = request.sessionPrincipal?.user;
      const enterprise = (await activeEnterprises(request.resourceActors ?? [])).find(
        (tenant) => tenant.id === body.tenantId
      );
      if (!source || !enterprise)
        throw new CreatorReviewError(403, '只有在职企业成员可以提交作品。');
      if (source.tenantId === enterprise.id)
        throw new CreatorReviewError(409, '请从个人作品提交，企业目录可在管理端直接维护。');
      const accountId = request.sessionPrincipal?.accountId;
      const captured = await captureReview(
        options,
        { tenantId: source.tenantId, userId: source.id },
        body.kind,
        body.sourceId,
        accountId ? { kind: 'account', id: accountId } : undefined
      );
      const result = await submit({
        actor: enterprise.actor,
        sourceTenantId: source.tenantId,
        kind: body.kind,
        workId: captured.workId,
        version: captured.version,
        capture: async () => captured
      });
      return reply.code(result.created ? 201 : 200).send(result.review);
    })
  );

  if (options.devices) {
    const devices = options.devices;
    const uploadProofs = new WeakMap<FastifyRequest, DeviceResourceAuthentication>();
    const membersFor = async (db: Database, proof: DeviceResourceAuthentication, lock = false) => {
      const identity = await readResourceIdentity(db, { account: proof }, lock);
      if (!identity) throw new CreatorReviewError(401, '设备企业连接已失效，请重新授权。');
      return identity.members.map((member) => ({ tenantId: member.tenant_id, userId: member.id }));
    };
    const authenticate = async (request: FastifyRequest): Promise<DeviceResourceAuthentication> => {
      const key = /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
      const device = key ? await devices.resolveDevicePrincipal({ deviceKey: key }) : null;
      if (!device) throw new CreatorReviewError(401, '设备企业连接已失效，请重新授权。');
      return {
        kind: 'device-resource',
        accountId: device.accountId,
        deviceId: device.deviceId,
        generation: device.generation
      };
    };
    app.post(
      creatorReviewDevicePath + '/list',
      handle(async (request) => {
        const proof = await authenticate(request);
        const input = creatorReviewDeviceList.parse(request.body);
        const enterprises = await activeEnterprises(await membersFor(pool, proof));
        return employeeList(enterprises, input, desktopReviewSource(proof.accountId, input.hostId));
      }, true)
    );
    app.post(
      creatorReviewDevicePath + '/submit',
      {
        bodyLimit: creatorReviewTransferLimit,
        // Reject unpaired callers before reading the larger device upload body.
        onRequest: handle(async (request) => {
          const proof = await authenticate(request);
          if (!(await membersFor(pool, proof)).length)
            throw new CreatorReviewError(403, '当前账号没有可用的企业成员权限。');
          uploadProofs.set(request, proof);
        }, true)
      },
      handle(async (request, reply) => {
        const proof = uploadProofs.get(request);
        if (!proof) throw new CreatorReviewError(401, '设备企业连接已失效，请重新授权。');
        const input = creatorReviewDeviceSubmit.parse(request.body);
        const enterprises = await activeEnterprises(await membersFor(pool, proof));
        const tenant = enterprises.find((entry) => entry.id === input.tenantId);
        if (!tenant) throw new CreatorReviewError(403, '只有在职企业成员可以提交作品。');
        const sourceTenantId = desktopReviewSource(proof.accountId, input.hostId);
        const { transfer } = input;
        const result = await submit({
          actor: tenant.actor,
          sourceTenantId,
          kind: transfer.kind,
          workId: transfer.kind === 'plugin' ? transfer.packageKey : transfer.workId,
          version: String(transfer.version),
          deviceDigest: deviceTransferDigest(transfer),
          capture: () =>
            stageDesktopReview(
              options,
              { tenantId: sourceTenantId, userId: tenant.actor.userId },
              transfer
            ),
          authorizeCommit: async (db) => {
            const members = await membersFor(db, proof, true);
            if (
              !members.some(
                (member) => member.tenantId === tenant.id && member.userId === tenant.actor.userId
              ) ||
              !(await options.authorize(tenant.actor, 'workspace.access'))
            )
              throw new CreatorReviewError(403, '提交期间企业成员权限发生变化。');
          }
        });
        return reply.code(result.created ? 201 : 200).send(result.review);
      }, true)
    );
  }

  app.get(
    adminPath,
    handle(async (request) => {
      const { tenantId, kind, beforeId } = adminQuery.parse(request.query);
      await managementActor(request, tenantId, kind);
      const { rows } = await pool.query<ReviewRow>(
        reviewRead +
          ` WHERE r.tenant_id=$1 AND r.kind=$2 AND ($3::text IS NULL OR r.id<$3)
         ORDER BY r.id DESC LIMIT 51`,
        [tenantId, kind, beforeId ?? null]
      );
      return {
        reviews: await Promise.all(rows.slice(0, 50).map((row) => view(pool, row))),
        nextCursor: rows.length > 50 ? rows[49]!.id : null
      };
    })
  );

  const enterpriseCommunity = async (request: FastifyRequest) => {
    const { tenantId, kind } = adminQuery.parse(request.query);
    const actor = await managementActor(request, tenantId, kind);
    const service = options.community?.();
    if (!service) throw new CreatorReviewError(503, '企业社区连接服务暂不可用。');
    return { actor, kind, service, communityActor: { tenantId, subjectId: tenantId } };
  };
  app.get(
    adminPath + '/community',
    handle(async (request) => {
      const { actor, service, communityActor } = await enterpriseCommunity(request);
      return {
        ...(await service.status(communityActor)),
        canManageConnection: await options.authorize(actor, 'app-store.manage')
      };
    })
  );
  app.post(
    adminPath + '/community',
    handle(async (request) => {
      const { actor, service, communityActor } = await enterpriseCommunity(request);
      if (!(await options.authorize(actor, 'app-store.manage')))
        throw new CreatorReviewError(403, '当前身份没有管理企业社区连接的权限。');
      const action = z
        .strictObject({ action: z.enum(['authorize', 'disconnect']) })
        .parse(request.body).action;
      if (action === 'authorize') return service.beginAuthorization(communityActor, true);
      return service.disconnect(communityActor);
    })
  );
  app.get(
    adminPath + '/:id/community',
    handle(async (request) => {
      const { actor, communityActor, service, kind } = await enterpriseCommunity(request);
      const { id } = z.object({ id: idSchema }).parse(request.params);
      const row = await detail(pool, actor.tenantId, id, kind);
      const status = await service.status(communityActor, false);
      if (!status.team || !status.account || status.reconnectRequired) return { review: null };
      return {
        review: await service.capabilityReview(
          communityActor,
          kind,
          JSON.stringify([row.source_tenant_id, row.work_id])
        )
      };
    })
  );
  app.post(
    adminPath + '/:id/community',
    handle(async (request, reply) => {
      const { actor, communityActor, service, kind } = await enterpriseCommunity(request);
      const { id } = z.object({ id: idSchema }).parse(request.params);
      const body = z
        .strictObject({
          key: z.string().regex(/^[a-z0-9][a-z0-9.-]{2,63}$/),
          version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
          expectedPublisherId: z.uuid(),
          expectedTeamId: z.uuid(),
          authorization: z.strictObject({
            agreed: z.literal(true),
            statementVersion: z.literal(linkeePublicationStatementVersion)
          }),
          compatibility: hubCompatibilitySchema.optional(),
          tags: z.array(z.string().trim().min(1).max(32)).min(1).max(12).optional()
        })
        .parse(request.body);
      const row = await detail(pool, actor.tenantId, id, kind);
      if (row.decision !== 'approved' || (await delivery(pool, row)) !== 'published')
        throw new CreatorReviewError(409, '请先完成企业审核并发布该版本。');
      const sourceId = JSON.stringify([row.source_tenant_id, row.work_id]);
      if (row.snapshot.kind === 'skill') {
        if (
          !row.target_id ||
          !row.target_revision_id ||
          !options.skillArtifacts ||
          !body.compatibility ||
          !body.tags
        )
          throw new CreatorReviewError(400, '请填写技能标签、支持的平台和客户端。');
        const exported = await exportCommunitySkill({
          skills: options.skills,
          artifacts: options.skillArtifacts,
          tenantId: actor.tenantId,
          skillId: row.target_id,
          revisionId: row.target_revision_id,
          slug: body.key,
          version: body.version
        });
        const result = await service.submitEnterpriseSkill(
          communityActor,
          sourceId,
          {
            slug: body.key,
            version: body.version,
            name: exported.name,
            summary: exported.summary,
            description: exported.description,
            files: exported.files,
            compatibility: body.compatibility,
            catalogMetadata: { tags: body.tags },
            authorization: body.authorization
          },
          body.expectedPublisherId,
          body.expectedTeamId
        );
        return reply.code(201).send(result);
      }
      const description =
        row.snapshot.kind === 'agent'
          ? localizedAsset(assetLocalization(row.snapshot.spec.metadata), 'zh-CN').description
          : localizedAsset(assetLocalization(row.snapshot.revision.originalManifest), 'zh-CN')
              .description;
      const result = await service.submitCapability(communityActor, {
        expectedPublisherId: body.expectedPublisherId,
        expectedTeamId: body.expectedTeamId,
        sourceId,
        kind: row.snapshot.kind,
        key: body.key,
        version: body.version,
        name: row.title.slice(0, 100),
        summary: (description || row.title).slice(0, 300),
        description: description.slice(0, 20_000),
        protocol: row.snapshot.kind === 'agent' ? 'agent' : 'native',
        authorization: body.authorization
      });
      return reply.code(201).send(result);
    })
  );

  app.get(
    adminPath + '/:id',
    handle(async (request) => {
      const { tenantId, kind } = adminQuery.parse(request.query);
      const actor = await managementActor(request, tenantId, kind);
      const { id } = z.object({ id: idSchema }).parse(request.params);
      const row = await detail(pool, tenantId, id, kind);
      const snapshot = row.snapshot;
      if (snapshot.kind === 'plugin') {
        const { revision } = snapshot;
        return {
          ...(await view(pool, row)),
          inspection: {
            kind,
            digest: revision.digest,
            files: revision.assets.map(({ path }) => path),
            manifest: revision.originalManifest,
            codeApproved:
              !!row.target_revision_id &&
              (await options.plugins?.codeApproved({
                actor: standardActor(actor),
                packageId: row.target_revision_id,
                revisionDigest: revision.digest
              })) === true
          }
        };
      }
      return { ...(await view(pool, row)), inspection: snapshot };
    })
  );

  app.get(
    adminPath + '/:id/file',
    handle(async (request) => {
      const { tenantId, kind, path } = adminQuery
        .extend({ path: z.string().min(1).max(1024) })
        .parse(request.query);
      await managementActor(request, tenantId, kind);
      const { id } = z.object({ id: idSchema }).parse(request.params);
      const { snapshot } = await detail(pool, tenantId, id, kind);
      if (snapshot.kind !== 'plugin') throw new CreatorReviewError(404, '没有可预览的插件文件。');
      return { content: await previewPluginFile(options, snapshot.revision, path) };
    })
  );

  app.post(
    adminPath + '/:id',
    handle(async (request) => {
      const { tenantId, kind } = adminQuery.parse(request.query);
      const actor = await managementActor(request, tenantId, kind);
      const { id } = z.object({ id: idSchema }).parse(request.params);
      const command = commands.parse(request.body);
      return pgCoordinatedTransaction(
        pool,
        options.databaseSchema + ':' + reviewCommandLock,
        async (db) => {
          const row = await detail(db, tenantId, id, kind);
          const snapshot = row.snapshot;
          const state = row.decision === 'approved' ? await delivery(db, row) : null;
          if (command.action === 'return') {
            if (row.decision === 'returned' && command.reason === row.reason) return view(db, row);
            if (row.decision !== 'pending' && state !== 'awaiting_publish')
              throw new CreatorReviewError(409, '此版本已处理，请刷新列表。');
            await db.query(
              `UPDATE enterprise_creator_reviews SET decision='returned',reason=$2,
            reviewed_by=$3,reviewed_at=now() WHERE id=$1`,
              [id, command.reason, actor.userId]
            );
          } else if (command.action === 'approve') {
            if (row.decision === 'approved') return view(db, row);
            if (row.decision !== 'pending') throw new CreatorReviewError(409, '此版本已退回。');
            const previous = await previousReview(db, row, true);
            if (snapshot.kind === 'agent') {
              const draft = await prepareAgentDraft(
                options.agents,
                actor,
                snapshot,
                agentAuthoringPrincipal(request) ?? undefined,
                id,
                previous?.target_id ?? null
              );
              await db.query(
                'UPDATE enterprise_creator_reviews SET target_id=$2,target_draft_version=$3 WHERE id=$1',
                [id, draft.agentId, draft.version]
              );
            }
            if (snapshot.kind === 'plugin') {
              const collision = await db.query(
                `SELECT 1 FROM enterprise_creator_reviews
                  WHERE tenant_id=$1 AND kind='plugin' AND work_id=$2
                    AND source_tenant_id<>$3 AND decision='approved' AND target_revision_id IS NOT NULL
                  LIMIT 1`,
                [tenantId, row.work_id, row.source_tenant_id]
              );
              if (collision.rowCount)
                throw new CreatorReviewError(
                  409,
                  '已有其他员工的同名插件，请退回并要求更改插件标识。'
                );
              const { packageId } = await preparePlugin(
                options,
                actor,
                snapshot.revision,
                id,
                previous?.target_revision_id ?? null
              );
              await db.query(
                'UPDATE enterprise_creator_reviews SET target_revision_id=$2 WHERE id=$1',
                [id, packageId]
              );
            }
            await db.query(
              "UPDATE enterprise_creator_reviews SET decision='approved', reviewed_by=$2, reviewed_at=now() WHERE id=$1",
              [id, actor.userId]
            );
          } else if (command.action === 'approve-code') {
            if (
              snapshot.kind !== 'plugin' ||
              (state !== 'awaiting_publish' && state !== 'not_ready') ||
              !row.target_revision_id ||
              command.digest !== snapshot.revision.digest ||
              !options.plugins
            )
              throw new CreatorReviewError(409, '请先审核当前插件版本。');
            const pluginActor = standardActor(actor);
            if (
              !(await options.plugins.codeApproved({
                actor: pluginActor,
                packageId: row.target_revision_id,
                revisionDigest: command.digest
              }))
            )
              await options.plugins.setCodeApproval(
                pluginActor,
                row.target_revision_id,
                command.digest,
                true
              );
          } else if (command.action === 'publish') {
            if (state === 'published') return view(db, row);
            if (state !== 'awaiting_publish' && !(kind === 'plugin' && state === 'not_ready'))
              throw new CreatorReviewError(409, '此版本当前不能发布，请刷新列表。');
            const previous = await previousReview(db, row, false);
            if (snapshot.kind === 'skill') {
              const revision = await publishSkill(
                options,
                actor,
                row.source_tenant_id,
                row.work_id,
                snapshot,
                previous?.target_revision_id ?? null
              );
              await db.query(
                'UPDATE enterprise_creator_reviews SET target_id=$2,target_revision_id=$3 WHERE id=$1',
                [id, revision.skillId, revision.id]
              );
            } else if (snapshot.kind === 'plugin' && options.plugins && row.target_revision_id) {
              const pluginActor = standardActor(actor);
              if (
                !(await options.plugins.codeApproved({
                  actor: pluginActor,
                  packageId: row.target_revision_id,
                  revisionDigest: snapshot.revision.digest
                }))
              )
                throw new CreatorReviewError(409, '请先确认此摘要对应的插件代码。');
              const targetId = row.target_id ?? previous?.target_id;
              let installation = targetId
                ? (await options.plugins.inspect(pluginActor, targetId)).installation
                : null;
              if (!installation || installation.observedState === 'tombstoned') {
                const key = 'enterprise-review:' + id;
                const collision = await db.query(
                  `SELECT 1 FROM plugin_installations i JOIN plugin_packages p ON p.tenant_id=i.tenant_id AND p.id=i.package_id
                WHERE i.tenant_id=$1 AND p.package_key=$2 AND i.scope_kind='tenant'
                  AND i.observed_state<>'tombstoned' AND i.idempotency_key<>$3`,
                  [tenantId, snapshot.revision.packageKey, key]
                );
                if (collision.rowCount)
                  throw new CreatorReviewError(409, '企业已有此插件的独立安装，请先处理该安装。');
                installation = (
                  await options.plugins.installWithRevision(pluginActor, {
                    packageId: row.target_revision_id,
                    scopeKind: 'tenant',
                    idempotencyKey: key
                  })
                ).installation;
              } else if (installation.packageId !== row.target_revision_id) {
                installation = await options.plugins.upgrade(
                  pluginActor,
                  installation.id,
                  installation.controlVersion,
                  row.target_revision_id
                );
              }
              if (installation.packageId !== row.target_revision_id)
                throw new CreatorReviewError(409, '插件版本切换尚未完成，请刷新后重试。');
              if (
                installation.desiredState !== 'enabled' ||
                installation.observedState === 'failed'
              )
                await options.plugins.enable(
                  pluginActor,
                  installation.id,
                  installation.controlVersion
                );
              await db.query('UPDATE enterprise_creator_reviews SET target_id=$2 WHERE id=$1', [
                id,
                installation.id
              ]);
            } else {
              throw new CreatorReviewError(409, '请在企业智能体编辑器完成检测后发布。');
            }
          } else {
            if (state === 'withdrawn') return view(db, row);
            if (state !== 'published' && state !== 'not_ready' && state !== 'superseded')
              throw new CreatorReviewError(409, '此版本尚未发布。');
            if (kind !== 'plugin') {
              const { rows: delivered } = await db.query<ReviewRow>(
                `SELECT * FROM enterprise_creator_reviews WHERE tenant_id=$1 AND source_tenant_id=$2
                AND kind=$3 AND work_id=$4 AND decision='approved' AND id<=$5 ORDER BY id`,
                [tenantId, row.source_tenant_id, kind, row.work_id, id]
              );
              for (const version of delivered) {
                if (kind === 'agent') {
                  for (const release of await readAgentReviewReleases(db, version)) {
                    if (!release.revoked)
                      await options.lifecycle.revokeRelease({
                        tenantId,
                        actor: actor.userId,
                        agentId: version.target_id!,
                        releaseId: release.id,
                        reasonCode: 'enterprise.withdrawn',
                        authorizeStoreRelease: () => options.authorize(actor, permission.agent)
                      });
                  }
                } else if (version.target_revision_id) {
                  await options.skills.revokeRevision({
                    tenantId,
                    actor: actor.userId,
                    revisionId: version.target_revision_id,
                    reasonCode: 'enterprise.withdrawn'
                  });
                }
              }
            }
            if (kind === 'plugin' && row.target_id && options.plugins) {
              const pluginActor = standardActor(actor);
              const { installation } = await options.plugins.inspect(pluginActor, row.target_id);
              if (installation.packageId !== row.target_revision_id)
                throw new CreatorReviewError(409, '此插件版本已被替代，请操作当前版本。');
              await options.plugins.revoke(
                pluginActor,
                installation.id,
                installation.controlVersion,
                'enterprise.withdrawn'
              );
            }
            await db.query('UPDATE enterprise_creator_reviews SET reason=$2 WHERE id=$1', [
              id,
              command.reason
            ]);
          }
          await audit(
            db,
            actor,
            id,
            command.action,
            'reason' in command ? { reason: command.reason } : {}
          );
          return view(db, await detail(db, tenantId, id, kind));
        }
      );
    })
  );
}

async function audit(db: Database, actor: Actor, id: string, action: string, payload: object) {
  await db.query(
    `INSERT INTO identity_audit_log (tenant_id,actor_user_id,action,resource_type,resource_id,payload,created_at)
      VALUES ($1,$2,$3,'enterprise_creator_review',$4,$5,now())`,
    [actor.tenantId, actor.userId, 'creator_review.' + action, id, payload]
  );
}

/** Keep publication and decisions on the same reviewed work serialized. */
export async function coordinateReviewedAgentRelease<T>(
  pool: Pool,
  databaseSchema: string,
  actor: Actor,
  agentId: string,
  revisionId: string,
  enterprise: boolean,
  publish: () => Promise<T>
) {
  const readLatest = (db: Database) =>
    db.query<{ decision: string; target_draft_version: string }>(
      `SELECT decision, target_draft_version FROM enterprise_creator_reviews
      WHERE tenant_id=$1 AND kind='agent' AND target_id=$2
      ORDER BY id DESC LIMIT 1`,
      [actor.tenantId, agentId]
    );
  if (!(await readLatest(pool)).rowCount) return publish();
  return pgCoordinatedTransaction(pool, databaseSchema + ':' + reviewCommandLock, async (db) => {
    const {
      rows: [row]
    } = await readLatest(db);
    const valid =
      enterprise &&
      row?.decision === 'approved' &&
      (
        await db.query(
          `SELECT 1 FROM agent_revisions v
        JOIN agent_candidates c ON c.tenant_id=v.tenant_id AND c.id=v.candidate_id
        WHERE v.tenant_id=$1 AND v.agent_id=$2 AND v.id=$3
          AND (c.source_evidence->>'draftVersion')::bigint = $4 LIMIT 1`,
          [actor.tenantId, agentId, revisionId, row.target_draft_version]
        )
      ).rowCount;
    if (!valid)
      throw new AgentPlatformError(
        'agent_admission_forbidden',
        '请从当前已通过企业审核的草稿生成并发布版本。'
      );
    return publish();
  });
}
