import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  isPeerApprovalLive,
  type A2APeerApprovalRecord,
  type A2APeerApprovalStore
} from '@keeco/protocol-a2a';
import { PeerCredentialManagementRefusedError } from './a2a.js';

/**
 * P25b closeout — the operator surface for approved outbound A2A peers and
 * their sealed credentials. Approvals are persistent authorization facts
 * (scope-owned, revisioned, terminally revocable); credential values are
 * sealed configuration sealed through defineSecretsBoxPeerCredentials and
 * never appear in any response. Every route gates `a2a.manage` (0055) — the
 * approval store and the credential boundary each re-verify liveness on
 * every outbound operation, so a revoke or rotation takes effect on the very
 * next send with no cache to wait out.
 */

export interface A2APeersRoutesOptions {
  /** Persistent approval facts (scope-keyed). */
  peerApprovals: A2APeerApprovalStore;
  /** The sealed credential management boundary (configure/revoke only here;
   * unsealing stays inside the outbound half). */
  credentials: {
    configure(input: {
      subject: { kind: string; id: string };
      peerId: string;
      headers: Record<string, string>;
    }): Promise<{
      peerId: string;
      credentialRef: string;
      origin: string;
      revision: number;
      updatedAt: Date;
    }>;
    revoke(input: { subject: { kind: string; id: string }; peerId: string }): Promise<boolean>;
  };
  /** The single deployment scope owning approvals and configurations. */
  scope: { tenantId: string; workspaceId: string };
  /** Composition-root a2a.manage judgment (fail-closed). */
  authorize: (actor: { tenantId: string; userId: string }) => Promise<boolean>;
  /** Session→actor mapping; absent principal answers 401. */
  resolveActor?: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

function problem(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  const detail = `${message} [${code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: message,
    status,
    code,
    detail,
    error: detail,
    requestId: request.id
  });
}

const approveSchema = z.strictObject({
  peerId: z.string().min(1).max(200),
  baseUrl: z.string().url(),
  cardJson: z.unknown(),
  cardVersion: z.string().min(1).max(200),
  credentialRef: z.string().min(1).max(200).nullable().optional()
});

const updateSchema = z.strictObject({
  baseUrl: z.string().url().optional(),
  enabled: z.boolean().optional(),
  cardJson: z.unknown().optional(),
  cardVersion: z.string().min(1).max(200).optional(),
  credentialRef: z.string().min(1).max(200).nullable().optional()
});

const credentialsSchema = z.strictObject({
  headers: z.record(z.string(), z.string().min(1))
});

function queryId(request: FastifyRequest): string {
  return ((request.query as Record<string, string | undefined>)['id'] ?? '').trim();
}

function view(record: A2APeerApprovalRecord) {
  return {
    peerId: record.peerId,
    baseUrl: record.baseUrl,
    cardVersion: record.cardVersion,
    credentialRef: record.credentialRef,
    revision: record.revision,
    enabled: record.enabled,
    live: isPeerApprovalLive(record),
    revokedAt: record.revokedAt?.toISOString() ?? null,
    approvedBy: record.approvedBy,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString()
  };
}

export function registerA2APeersRoutes(app: FastifyInstance, options: A2APeersRoutesOptions): void {
  const { peerApprovals, credentials, scope } = options;
  const { tenantId, workspaceId } = scope;

  const requireManage = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = options.resolveActor?.(request) ?? null;
    if (!actor) {
      problem(reply, request, 401, 'authentication_required', '请先登录。');
      return null;
    }
    // Approvals and sealed credentials live under the deployment scope, so the
    // caller must belong to that same tenant. a2a.manage alone is not enough:
    // a foreign tenant_admin must not read or mutate this deployment's peers.
    // Mirrors a2a.ts's principal-vs-scope tenant check.
    if (actor.tenantId !== tenantId) {
      problem(reply, request, 403, 'a2a_scope_tenant_mismatch', 'A2A 对端管理仅限当前企业使用。');
      return null;
    }
    if (!(await options.authorize(actor))) {
      problem(reply, request, 403, 'a2a_manage_required', '需要 A2A 对端管理权限。');
      return null;
    }
    return actor;
  };

  app.get('/api/v1/a2a-peers', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const records = await peerApprovals.listPeerApprovals({ tenantId, workspaceId });
    return reply.send({ data: records.map(view) });
  });

  app.post('/api/v1/a2a-peers/approve', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const parsed = approveSchema.safeParse(request.body);
    if (!parsed.success)
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 对端审批内容无效。');
    try {
      const record = await peerApprovals.approvePeer({
        peerId: parsed.data.peerId,
        tenantId,
        workspaceId,
        cardJson: parsed.data.cardJson,
        cardVersion: parsed.data.cardVersion,
        baseUrl: parsed.data.baseUrl,
        credentialRef: parsed.data.credentialRef ?? null,
        approvedBy: `user:${actor.userId}`,
        now: new Date()
      });
      return reply.code(201).send(view(record));
    } catch {
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 对端审批内容无效。');
    }
  });

  app.post('/api/v1/a2a-peers/update', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const id = queryId(request);
    if (id === '')
      return problem(reply, request, 400, 'invalid_a2a_peer_request', '缺少 A2A 对端标识。');
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success)
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 对端更新内容无效。');
    try {
      const record = await peerApprovals.updatePeer({
        peerId: id,
        tenantId,
        workspaceId,
        ...(parsed.data.cardJson !== undefined ? { cardJson: parsed.data.cardJson } : {}),
        ...(parsed.data.cardVersion !== undefined ? { cardVersion: parsed.data.cardVersion } : {}),
        ...(parsed.data.baseUrl !== undefined ? { baseUrl: parsed.data.baseUrl } : {}),
        ...(parsed.data.credentialRef !== undefined
          ? { credentialRef: parsed.data.credentialRef }
          : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
        now: new Date()
      });
      if (record === null)
        return problem(reply, request, 404, 'a2a_peer_not_found', '未找到该 A2A 对端审批记录。');
      return reply.send(view(record));
    } catch {
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 对端更新内容无效。');
    }
  });

  app.post('/api/v1/a2a-peers/revoke', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const id = queryId(request);
    if (id === '')
      return problem(reply, request, 400, 'invalid_a2a_peer_request', '缺少 A2A 对端标识。');
    const revoked = await peerApprovals.revokePeer({
      peerId: id,
      tenantId,
      workspaceId,
      now: new Date()
    });
    if (!revoked)
      return problem(reply, request, 404, 'a2a_peer_not_found', '未找到该 A2A 对端审批记录。');
    return reply.send({ id, status: 'revoked' });
  });

  app.post('/api/v1/a2a-peers/credentials', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const id = queryId(request);
    if (id === '')
      return problem(reply, request, 400, 'invalid_a2a_peer_request', '缺少 A2A 对端标识。');
    const parsed = credentialsSchema.safeParse(request.body);
    if (!parsed.success)
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 凭据内容无效。');
    if (Object.keys(parsed.data.headers).length === 0)
      return problem(reply, request, 400, 'invalid_a2a_peer_request', '凭据请求头不能为空。');
    try {
      const stored = await credentials.configure({
        subject: { kind: 'user', id: actor.userId },
        peerId: id,
        headers: parsed.data.headers
      });
      // No ciphertext ever leaves the boundary — the view is metadata only.
      return reply.code(201).send({
        peerId: stored.peerId,
        credentialRef: stored.credentialRef,
        origin: stored.origin,
        revision: stored.revision,
        updatedAt: stored.updatedAt.toISOString()
      });
    } catch (error) {
      if (error instanceof PeerCredentialManagementRefusedError)
        return problem(reply, request, 403, 'a2a_manage_required', error.message);
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 凭据配置失败。');
    }
  });

  app.post('/api/v1/a2a-peers/credentials/delete', async (request, reply) => {
    const actor = await requireManage(request, reply);
    if (!actor) return reply;
    const id = queryId(request);
    if (id === '')
      return problem(reply, request, 400, 'invalid_a2a_peer_request', '缺少 A2A 对端标识。');
    try {
      const revoked = await credentials.revoke({
        subject: { kind: 'user', id: actor.userId },
        peerId: id
      });
      return reply.send({ id, revoked });
    } catch (error) {
      if (error instanceof PeerCredentialManagementRefusedError)
        return problem(reply, request, 403, 'a2a_manage_required', error.message);
      return problem(reply, request, 400, 'invalid_a2a_peer_request', 'A2A 凭据撤销失败。');
    }
  });
}
