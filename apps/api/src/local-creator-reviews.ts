import type { HttpRemoteIndexOptions } from '@keeco/connections';
import { verifyConnectionInstance } from '@keeco/execution-plane/portable';
import type { AccountConnections } from '@keeco/identity';
import { AgentPlatformError } from '@keeco/plugins/agents';
import { SkillError } from '@keeco/plugins/skills';
import { StandardPluginError } from '@keeco/plugin-platform';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  captureDesktopReview,
  creatorReviewDevicePath,
  creatorReviewTransferLimit
} from './creator-review-device-transfer.js';
import {
  CreatorReviewError,
  creatorReviewId,
  creatorReviewKind,
  creatorReviewQuery,
  type ReviewAssets
} from './enterprise-creator-review-assets.js';
import { sameOrigin } from './management-credentials.js';

const path = '/api/self/v1/creator-reviews';
const review = z.object({
  id: creatorReviewId,
  tenantId: z.string(),
  tenantName: z.string(),
  submittedBy: z.string(),
  kind: creatorReviewKind,
  workId: z.string(),
  title: z.string(),
  sourceVersion: z.string(),
  decision: z.enum(['pending', 'returned', 'approved']),
  delivery: z
    .enum([
      'awaiting_publish',
      'published',
      'withdrawn',
      'superseded',
      'not_ready',
      'withdraw_pending'
    ])
    .nullable(),
  reason: z.string(),
  submittedAt: z.iso.datetime(),
  reviewedAt: z.iso.datetime().nullable(),
  targetId: z.string().nullable()
});
const listResponse = z.object({
  targets: z.array(z.object({ id: z.string(), name: z.string() })),
  reviews: z.array(review).max(50),
  nextCursor: creatorReviewId.nullable()
});
const problem = z.object({ error: z.object({ message: z.string().max(2048) }) });
type LocalReviewActor = { tenantId: string; userId: string; ownerId: string };

async function readResponse(response: Response) {
  const stream = response.body?.getReader();
  if (!stream) return null;
  try {
    const chunks = [];
    let size = 0;
    while (true) {
      const chunk = await stream.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2 * 1024 * 1024) throw new CreatorReviewError(502, '企业审核记录超过读取限制。');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
  } finally {
    await stream.cancel();
  }
}

export function registerLocalCreatorReviews(
  app: FastifyInstance,
  options: {
    assets: ReviewAssets;
    links: Pick<AccountConnections, 'list'>;
    targets: Pick<HttpRemoteIndexOptions, 'targetFor' | 'linkIdsFor'>;
    currentOwner: () => Promise<LocalReviewActor | null>;
    fetchImpl?: typeof fetch;
  }
) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const authorize = async (request: FastifyRequest) => {
    const actor = request.localActor;
    if (!actor?.ownerId) throw new CreatorReviewError(401, '请先解锁本机 KeeCo。');
    return { tenantId: actor.tenantId, userId: actor.userId, ownerId: actor.ownerId };
  };
  const resolveLink = async (actor: LocalReviewActor, linkId: string) => {
    const link = (await options.links.list(actor.ownerId)).find(
      (row) => row.id === linkId && row.state === 'connected'
    );
    const target = await options.targets.targetFor({ scope: actor, linkId });
    if (!link || target.linkId !== linkId || !target.origin || target.credential?.kind !== 'ok')
      throw new CreatorReviewError(409, '企业连接不可用，请在企业连接中重新授权。');
    const origin = new URL(target.origin);
    if (
      origin.origin !== new URL(link.baseUrl).origin ||
      (origin.protocol !== 'https:' &&
        !(origin.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(origin.hostname)))
    )
      throw new CreatorReviewError(409, '企业连接地址无法安全验证。');
    return { link, target, origin, deviceKey: target.credential.deviceKey };
  };
  const call = async (
    actor: LocalReviewActor,
    linkId: string,
    action: 'list' | 'submit',
    input: object
  ) => {
    try {
      const first = await resolveLink(actor, linkId);
      await verifyConnectionInstance(first.link, fetchImpl);
      const live = await resolveLink(actor, linkId);
      const owner = await options.currentOwner();
      if (
        live.origin.origin !== first.origin.origin ||
        live.link.instanceId !== first.link.instanceId ||
        live.link.accountId !== first.link.accountId ||
        live.link.deviceId !== first.link.deviceId ||
        owner?.ownerId !== actor.ownerId ||
        owner.userId !== actor.userId ||
        owner.tenantId !== actor.tenantId
      )
        throw new CreatorReviewError(409, '企业连接已更新，请重新选择企业。');
      const body = JSON.stringify({ ...input, hostId: actor.ownerId });
      if (Buffer.byteLength(body) > creatorReviewTransferLimit)
        throw new CreatorReviewError(413, '作品文件超过企业送审大小限制。');
      const response = await fetchImpl(
        live.origin.origin + creatorReviewDevicePath + '/' + action,
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
          headers: {
            authorization: 'Bearer ' + live.deviceKey,
            'content-type': 'application/json'
          },
          body
        }
      );
      if (response.status === 401)
        throw new CreatorReviewError(409, '设备企业连接已失效，请重新授权。');
      if (response.status === 404)
        throw new CreatorReviewError(409, '该企业服务还未启用桌面作品审核。');
      if (response.status === 413)
        throw new CreatorReviewError(413, '作品文件超过企业送审大小限制。');
      const data = await readResponse(response);
      if (!response.ok) {
        const error = problem.safeParse(data);
        throw new CreatorReviewError(
          response.status,
          error.success ? error.data.error.message : '企业审核服务暂未接受此请求。'
        );
      }
      return { data, status: response.status, host: live.origin.host };
    } catch (error) {
      if (error instanceof CreatorReviewError) throw error;
      throw new CreatorReviewError(502, '暂时无法连接企业审核服务，请检查连接后重试。');
    }
  };

  const handle =
    (run: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      try {
        if (request.method !== 'GET' && !sameOrigin(request))
          throw new CreatorReviewError(403, '请在当前 KeeCo 窗口提交作品。');
        return await run(request, reply);
      } catch (error) {
        const status =
          error instanceof CreatorReviewError
            ? error.status
            : error instanceof z.ZodError
              ? 400
              : error instanceof AgentPlatformError || error instanceof SkillError
                ? error.code.endsWith('_not_found')
                  ? 404
                  : 409
                : error instanceof StandardPluginError
                  ? error.code === 'unauthorized'
                    ? 403
                    : 409
                  : null;
        if (status === null) throw error;
        const message =
          error instanceof z.ZodError ? '审核请求参数有误。' : (error as Error).message;
        return reply.code(status).send({ error: { code: 'enterprise_creator_review', message } });
      }
    };

  app.get(
    path,
    handle(async (request) => {
      const actor = await authorize(request);
      const query = creatorReviewQuery.parse(request.query);
      const links = await options.targets.linkIdsFor(actor);
      const results = await Promise.allSettled(
        links.map(async (linkId) => {
          const remote = await call(actor, linkId, 'list', query);
          const body = listResponse.safeParse(remote.data);
          if (!body.success) throw new CreatorReviewError(502, '企业审核记录格式无效。');
          return { linkId, host: remote.host, ...body.data };
        })
      );
      const targets = [];
      const reviews = [];
      const unavailable = [];
      let more = false;
      for (const result of results) {
        if (result.status === 'rejected') {
          unavailable.push(
            result.reason instanceof CreatorReviewError
              ? result.reason.message
              : '企业审核连接暂不可用。'
          );
          continue;
        }
        const { linkId, host, ...rows } = result.value;
        const label = (name: string) => (links.length > 1 ? name + ' · ' + host : name);
        targets.push(
          ...rows.targets.map((tenant) => ({
            id: linkId + '/' + tenant.id,
            name: label(tenant.name)
          }))
        );
        reviews.push(
          ...rows.reviews.map((item) => ({
            ...item,
            tenantId: linkId + '/' + item.tenantId,
            tenantName: label(item.tenantName)
          }))
        );
        more ||= !!rows.nextCursor;
      }
      reviews.sort((a, b) => b.id.localeCompare(a.id));
      return {
        desktop: true,
        unavailable: [...new Set(unavailable)],
        targets,
        reviews: reviews.slice(0, 50),
        nextCursor: more || reviews.length > 50 ? (reviews[49]?.id ?? null) : null
      };
    })
  );

  app.post(
    path,
    handle(async (request, reply) => {
      const actor = await authorize(request);
      const body = z
        .strictObject({
          tenantId: z.string().min(1).max(512),
          kind: creatorReviewKind,
          sourceId: creatorReviewId
        })
        .parse(request.body);
      const parts = body.tenantId.split('/');
      const linkId = creatorReviewId.parse(parts[0]);
      const tenantId = z.string().min(1).max(256).parse(parts[1]);
      if (parts.length !== 2) throw new CreatorReviewError(400, '请选择有效的企业连接。');
      await resolveLink(actor, linkId);
      const transfer = await captureDesktopReview(options.assets, actor, body.kind, body.sourceId);
      const remote = await call(actor, linkId, 'submit', { tenantId, transfer });
      const result = review.safeParse(remote.data);
      if (!result.success || result.data.tenantId !== tenantId || result.data.kind !== body.kind)
        throw new CreatorReviewError(502, '企业未返回对应的送审记录，请刷新状态后再试。');
      return reply.code(remote.status).send({ ...result.data, tenantId: body.tenantId });
    })
  );
}
