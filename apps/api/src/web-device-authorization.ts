import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  newSessionToken,
  hashSessionToken,
  type AccountIdentityStorePort,
  type DeviceAccess
} from '@keeco/identity';
import { sameOrigin } from './management-credentials.js';

const codeInput = z.strictObject({
  code: z
    .string()
    .max(32)
    .transform((value) => value.replace(/[\s-]/g, '').toUpperCase())
    .pipe(z.string().regex(/^[A-Z0-9]{16}$/))
});
const secretInput = z.strictObject({ secret: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/) });
const effectiveNow =
  'GREATEST(now(), COALESCE((SELECT floor FROM identity_trust_clock WHERE singleton=1), now()))';

/** The link identifier locates a request. Only the 256-bit host secret can consume it.
 * Approval creates a normal pairing invitation, retaining its atomic consume,
 * credential generation, cancellation and subsequent revocation semantics. */
export function registerWebDeviceAuthorization(
  app: FastifyInstance,
  deps: {
    pool: Pool;
    accounts: Pick<AccountIdentityStorePort, 'resolve'>;
    access: DeviceAccess;
    admitDevicePlugin?(
      proof: import('@keeco/identity').AccountAuthentication
    ): Promise<(client: import('pg').PoolClient) => Promise<void>>;
    readCookie(request: FastifyRequest): string | null;
  }
) {
  const limits = new Map<string, { start: number; count: number }>();
  const admit = (request: FastifyRequest, limit: number) => {
    const now = Date.now();
    for (const [key, value] of limits) if (now - value.start >= 60000) limits.delete(key);
    const key = `${request.ip}:${request.routeOptions.url}`;
    const entry = limits.get(key) ?? { start: now, count: 0 };
    if (limits.size > 10000 && !limits.has(key)) return false;
    entry.count += 1;
    limits.set(key, entry);
    return entry.count <= limit;
  };
  const failure = {
    error: {
      code: 'device_authorization_unavailable',
      message: '设备授权请求无效、已使用或已过期，请回到 KeeCo 应用重新发起。'
    }
  };
  app.post('/api/v1/device-access/authorization/start', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!admit(request, 8))
      return reply.code(429).send({ error: { message: '请求较多，请稍后重试。' } });
    const body = z
      .strictObject({ deviceName: z.string().trim().min(1).max(80) })
      .safeParse(request.body);
    if (!body.success) return reply.code(400).send(failure);
    // 32-symbol alphabet avoids ambiguous I/L/O/U; 16 characters = 80 bits.
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    // Rejection sampling avoids modulo bias.
    let code = '';
    while (code.length < 16)
      for (const byte of randomBytes(24)) {
        if (byte < Math.floor(256 / alphabet.length) * alphabet.length)
          code += alphabet[byte % alphabet.length];
        if (code.length === 16) break;
      }
    const secret = newSessionToken();
    const row = (
      await deps.pool.query(
        `INSERT INTO identity_device_authorization_requests(id,user_code_hash,device_secret_hash,device_name,expires_at)
       VALUES($1,$2,$3,$4,${effectiveNow}+interval '10 minutes') RETURNING expires_at`,
        [newEntityId(), hashSessionToken(code), hashSessionToken(secret), body.data.deviceName]
      )
    ).rows[0];
    return {
      userCode: code.match(/.{4}/g)!.join('-'),
      secret,
      expiresAt: row.expires_at.toISOString(),
      verificationPath: '/device/authorize',
      interval: 3
    };
  });
  for (const action of ['inspect', 'approve'] as const) {
    app.post(`/api/v1/account/device-authorization/${action}`, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!sameOrigin(request)) return reply.code(403).send();
      if (!admit(request, 20)) return reply.code(429).send(failure);
      const principal = await deps.accounts.resolve(deps.readCookie(request) ?? '');
      if (!principal) return reply.code(401).send({ error: { message: '请先登录 KeeCo。' } });
      const checkPairing = await deps.admitDevicePlugin?.(principal.authentication);
      const body = (
        action === 'approve'
          ? codeInput.extend({ confirmAccountId: z.string().min(1).max(200) })
          : codeInput
      ).safeParse(request.body);
      if (!body.success) return reply.code(400).send(failure);
      if (
        action === 'approve' &&
        (!('confirmAccountId' in body.data) ||
          body.data.confirmAccountId !== principal.authentication.accountId)
      )
        return reply.code(409).send({ error: { message: '登录账号已变化，请重新核验设备。' } });
      const client = await deps.pool.connect();
      try {
        await client.query('BEGIN');
        const pending = (
          await client.query(
            `SELECT * FROM identity_device_authorization_requests WHERE user_code_hash=$1 AND canceled_at IS NULL
           AND approved_account_id IS NULL AND expires_at>${effectiveNow} FOR UPDATE`,
            [hashSessionToken(body.data.code)]
          )
        ).rows[0];
        if (!pending) {
          await client.query('ROLLBACK');
          return reply.code(409).send(failure);
        }
        if (action === 'approve') {
          await checkPairing?.(client);
          // Recheck the exact Web session and its device inside the grant transaction.
          const session = (
            await client.query(
              `SELECT s.device_id FROM identity_account_sessions s
             JOIN identity_accounts a ON a.id=s.account_id AND a.status='active' AND a.authentication_mode='account'
             JOIN identity_account_credentials c ON c.account_id=a.id AND c.version=s.credential_version
             JOIN identity_login_devices d ON d.id=s.device_id AND d.account_id=a.id AND d.blocked_at IS NULL
             WHERE s.id=$1 AND s.account_id=$2 AND s.revoked_at IS NULL AND s.expires_at>${effectiveNow}`,
              [principal.authentication.sessionId, principal.authentication.accountId]
            )
          ).rows[0];
          if (!session) {
            await client.query('ROLLBACK');
            return reply.code(401).send();
          }
          const invitationId = newEntityId();
          await client.query(
            `INSERT INTO identity_pairing_invitations(id,account_id,issuing_device_id,purpose,code_hash,max_attempts,attempts,created_at,expires_at)
             VALUES($1,$2,$3,'device-connect',$4,5,0,${effectiveNow},$5)`,
            [
              invitationId,
              principal.authentication.accountId,
              session.device_id,
              pending.device_secret_hash,
              pending.expires_at
            ]
          );
          await client.query(
            'UPDATE identity_device_authorization_requests SET approved_account_id=$2,invitation_id=$3 WHERE id=$1',
            [pending.id, principal.authentication.accountId, invitationId]
          );
          await client.query(`INSERT INTO identity_trust_clock(singleton,floor) VALUES(1,now())
            ON CONFLICT(singleton) DO UPDATE SET floor=GREATEST(identity_trust_clock.floor,EXCLUDED.floor)`);
          await client.query(
            `INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at)
            VALUES('',NULL,'account',$1,'account.device.authorize','pairing_invitation',$2,'{}',now())`,
            [principal.authentication.accountId, invitationId]
          );
        }
        await client.query('COMMIT');
        return {
          deviceName: pending.device_name,
          accountId: principal.authentication.accountId,
          displayName: principal.displayName,
          expiresAt: pending.expires_at.toISOString(),
          approved: action === 'approve'
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
  }
  for (const action of ['status', 'cancel'] as const) {
    app.post(`/api/v1/device-access/authorization/${action}`, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!admit(request, 60)) return reply.code(429).send(failure);
      const body = secretInput.safeParse(request.body);
      if (!body.success) return reply.code(400).send(failure);
      const client = await deps.pool.connect();
      try {
        await client.query('BEGIN');
        const row = (
          await client.query(
            `SELECT *,expires_at<=${effectiveNow} AS expired FROM identity_device_authorization_requests WHERE device_secret_hash=$1 FOR UPDATE`,
            [hashSessionToken(body.data.secret)]
          )
        ).rows[0];
        if (!row) {
          await client.query('ROLLBACK');
          return reply.code(404).send(failure);
        }
        if (action === 'cancel' && !row.canceled_at) {
          if (row.invitation_id) await deps.access.revoke(body.data.secret, body.data.secret);
          await client.query(
            'UPDATE identity_device_authorization_requests SET canceled_at=now() WHERE id=$1',
            [row.id]
          );
        }
        await client.query('COMMIT');
        return {
          state:
            action === 'cancel' || row.canceled_at
              ? 'canceled'
              : row.expired
                ? 'expired'
                : row.approved_account_id
                  ? 'approved'
                  : 'pending'
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
  }
}
