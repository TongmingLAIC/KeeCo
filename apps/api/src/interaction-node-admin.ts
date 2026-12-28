/**
 * Node pairing administration — the owner-facing
 * HTTP surface of the PairingAuthority:
 *
 *   POST /api/v1/interactions/node-pairings           issue a pairing code
 *   POST /api/v1/interactions/node-pairings/consume   node side: code → credential
 *   GET  /api/v1/interactions/nodes                   list the account's nodes
 *   POST /api/v1/interactions/nodes/:nodeId/revoke    revoke a credential
 *
 * The issue/list/revoke routes key everything by the authoritative account
 * the session layer resolved (AGENTS.md accountId 边界) — never a user id,
 * never a body-supplied account. The consume route is deliberately
 * session-less: the node holds no session yet, and the single-use,
 * expiring pairing code issued to an authenticated owner IS the
 * entitlement. It is exempted from the session guard in app.ts alongside
 * the logout/receipt precedents, and it answers 404/410 with no oracle
 * about WHICH part failed.
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  entityIdSchema,
  interactionKindSchema,
  providerAliasSchema
} from '@keeco/interaction-contracts';
import type { PairingAuthority } from '@keeco/interaction-node';
import { hashSessionToken, LoginDeviceError } from '@keeco/identity';

const PAIRING_TTL_DEFAULT_MS = 10 * 60_000;
const PAIRING_TTL_MAX_MS = 60 * 60_000;

const issueBodySchema = z.strictObject({
  /** Reused device identity when the owner is re-pairing a known device. */
  deviceId: entityIdSchema.optional(),
  /** Capability scope being granted — pairing confirms exactly this, never wider. */
  kinds: z.array(interactionKindSchema).min(1).max(2),
  providers: z.array(providerAliasSchema).min(1).max(8),
  ttlMs: z.number().int().min(1_000).max(PAIRING_TTL_MAX_MS).optional()
});

const consumeBodySchema = z.strictObject({
  code: z.string().min(6).max(16),
  nodeId: entityIdSchema
});

const revokeBodySchema = z.strictObject({ reason: z.string().min(1).max(200) });

const revokeParamsSchema = z.strictObject({ nodeId: entityIdSchema });

export interface InteractionNodeAdminOptions {
  readonly authority: PairingAuthority;
  readonly authorityDomain: string;
  /** Absolute clock; injected by composition, tests fix it. */
  readonly now?: () => number;
  /**
   * Fired after a successful consume, once the credential is durable.
   * Composition binds the node into the account's device domain here
   * (identity_login_devices lineage); failures are the caller's to log and
   * must NOT undo pairing — the credential, not the device row, is the auth.
   * One exception, handled by the consume route itself: a DEVICE_BLOCKED
   * rejection refuses the pairing and revokes the fresh credential (the
   * block outranks a pairing code issued before it).
   */
  readonly onPaired?: (input: {
    claims: import('@keeco/interaction-contracts').NodeCredentialClaims;
    ip: string;
    userAgent?: string | undefined;
  }) => Promise<void>;
}

/**
 * The authoritative account of the caller, or a 403 when the session could
 * not resolve one — the same boundary every other interaction route enforces.
 */
function accountIdOf(request: FastifyRequest): string | null {
  return request.sessionPrincipal?.accountId ?? null;
}

/**
 * The inverse of the onPaired bookkeeping: blocking a login device must also
 * revoke the node credentials paired through it (bindLoginDevice keys the
 * device row by hashSessionToken(claims.deviceId), so key_hash is the match).
 * The credential — not the device row — is a live node's auth, and blocking
 * already refuses re-pairing (DEVICE_BLOCKED); without this revocation a
 * blocked device's existing node keeps its command path until the credential
 * is separately revoked. One device may have SEVERAL live credentials (re-
 * pairing reuses deviceId with a fresh nodeId) — all of them die. Already-
 * revoked nodes keep their original revocation facts. Never throws: a failed
 * revocation logs and the loop continues, and it must not undo the block
 * (which is durable by the time this runs).
 */
export async function revokePairedNodesOfDevice(
  authority: PairingAuthority,
  input: { accountId: string; deviceKeyHash: string },
  options: { now: number; onWarn?: (message: string) => void }
): Promise<string[]> {
  const revoked: string[] = [];
  for (const node of authority.accountNodes(input.accountId)) {
    if (node.revokedAt !== null) continue;
    if (hashSessionToken(node.claims.deviceId) !== input.deviceKeyHash) continue;
    const done = await authority
      .revoke({ nodeId: node.claims.nodeId, reason: 'device_blocked', now: options.now })
      .catch((error: unknown) => {
        options.onWarn?.(
          `blocking device of account ${input.accountId} could not revoke node ${node.claims.nodeId}: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
        return false;
      });
    if (done) revoked.push(node.claims.nodeId);
  }
  return revoked;
}

export function registerInteractionNodeAdminRoutes(
  app: FastifyInstance,
  options: InteractionNodeAdminOptions
) {
  const now = options.now ?? (() => Date.now());

  app.post('/api/v1/interactions/node-pairings', async (request, reply) => {
    const accountId = accountIdOf(request);
    if (!accountId)
      return reply.code(403).send({
        error: {
          code: 'account_resolution_required',
          message: '会话未能解析到权威账号（accountId）。'
        }
      });
    const body = issueBodySchema.parse(request.body ?? {});
    const issued = await options.authority.issuePairing({
      accountId,
      deviceId: body.deviceId ?? newEntityId(),
      kinds: body.kinds,
      providers: body.providers,
      authorityDomain: options.authorityDomain,
      ttlMs: body.ttlMs ?? PAIRING_TTL_DEFAULT_MS,
      now: now()
    });
    // The code is handed to the owner ONCE; only its digest is durable.
    return reply.code(201).send({ code: issued.code, expiresMs: issued.expiresMs });
  });

  app.post('/api/v1/interactions/node-pairings/consume', async (request, reply) => {
    const body = consumeBodySchema.parse(request.body ?? {});
    const consumed = await options.authority.consumePairing({
      code: body.code,
      nodeId: body.nodeId,
      now: now()
    });
    if (consumed.status === 'refused') {
      if (consumed.reason === 'node_id_conflict') {
        return reply.code(409).send({
          error: {
            code: 'node_id_conflict',
            message: '该节点标识已被占用，请使用新的节点标识重新配对。'
          }
        });
      }
      // Expired codes answer 410 (gone for good); unknown codes 404 — a
      // probing caller learns nothing about OTHER codes that may exist.
      const status = consumed.reason === 'pairing_expired' ? 410 : 404;
      return reply.code(status).send({
        error: { code: consumed.reason, message: '配对码无效或已过期。' }
      });
    }
    // Device-domain bookkeeping rides along; its failure never undoes the
    // already-durable pairing (the composition-side callback logs its own) —
    // EXCEPT a blocked device: the block is the newer, stronger decision
    // about this device, so the just-durable credential dies immediately and
    // the node learns the device is banned instead of holding a live secret.
    if (options.onPaired) {
      try {
        await options.onPaired({
          claims: consumed.credential.claims,
          ip: request.ip,
          userAgent: request.headers['user-agent']
        });
      } catch (error) {
        if (error instanceof LoginDeviceError && error.code === 'DEVICE_BLOCKED') {
          await options.authority
            .revoke({ nodeId: body.nodeId, reason: 'device_blocked', now: now() })
            .catch(() => undefined);
          return reply.code(403).send({
            error: { code: 'device_blocked', message: '此设备已被禁止访问，无法完成配对。' }
          });
        }
      }
    }
    return reply.code(200).send({
      claims: consumed.credential.claims,
      // The plaintext secret travels exactly once, on this response.
      secret: consumed.credential.secret
    });
  });

  app.get('/api/v1/interactions/nodes', async (request, reply) => {
    const accountId = accountIdOf(request);
    if (!accountId)
      return reply.code(403).send({
        error: {
          code: 'account_resolution_required',
          message: '会话未能解析到权威账号（accountId）。'
        }
      });
    const nodes = options.authority.accountNodes(accountId);
    return reply.code(200).send({
      nodes: nodes.map((node) => ({
        nodeId: node.claims.nodeId,
        deviceId: node.claims.deviceId,
        kinds: node.claims.kinds,
        providers: node.claims.providers,
        authorityDomain: node.claims.authorityDomain,
        revokedAt: node.revokedAt,
        revocationReason: node.revocationReason
      }))
    });
  });

  app.post('/api/v1/interactions/nodes/:nodeId/revoke', async (request, reply) => {
    const accountId = accountIdOf(request);
    if (!accountId)
      return reply.code(403).send({
        error: {
          code: 'account_resolution_required',
          message: '会话未能解析到权威账号（accountId）。'
        }
      });
    const params = revokeParamsSchema.parse(request.params);
    const body = revokeBodySchema.parse(request.body ?? {});
    const overview = options.authority.nodeOverview(params.nodeId);
    // Unknown and foreign-owned nodes are indistinguishable (404) — the
    // revoke right follows the credential's account, not the path.
    if (!overview || overview.claims.accountId !== accountId)
      return reply.code(404).send({
        error: { code: 'node_not_found', message: '该账号下没有此节点。' }
      });
    const revoked = await options.authority.revoke({
      nodeId: params.nodeId,
      reason: body.reason,
      now: now()
    });
    if (!revoked)
      return reply.code(409).send({
        error: { code: 'node_revoke_conflict', message: '撤销未生效，请重试。' }
      });
    return reply.code(200).send({ nodeId: params.nodeId, revoked: true });
  });
}
