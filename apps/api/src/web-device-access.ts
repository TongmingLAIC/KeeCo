import type { FastifyInstance, FastifyRequest } from 'fastify';
import { accountConnectionCard } from '@keeco/contracts';
import { z } from 'zod';
import { isEntityId } from '@keeco/ids';
import type { AccountIdentityStorePort, DeviceTrustPort, DeviceAccess } from '@keeco/identity';
import { sameOrigin } from './management-credentials.js';

export function registerWebDeviceAccess(
  app: FastifyInstance,
  deps: {
    accounts: Pick<AccountIdentityStorePort, 'resolve'>;
    devices: DeviceTrustPort;
    access: DeviceAccess;
    readCookie(request: FastifyRequest): string | null;
  }
) {
  const bearer = (request: FastifyRequest) =>
    /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '';
  app.get('/api/v1/connection-instance', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { protocolVersion: 1, instanceId: await deps.access.instanceId() };
  });
  app.get('/api/v1/account/connection', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const principal = await deps.accounts.resolve(deps.readCookie(request) ?? '');
    if (!principal) return reply.code(401).send();
    const accountId = principal.authentication.accountId;
    const devices = await deps.access.list(accountId);
    return {
      mode: 'cloud',
      instanceId: await deps.access.instanceId(),
      connections: devices
        .filter((device) => !device.revoked)
        .map((device) => ({
          id: device.id,
          deviceId: device.id,
          accountId,
          name: device.name,
          baseUrl: `${request.protocol}://${request.host}`,
          state: 'connected' as const,
          availability: 'available' as const
        }))
    };
  });
  app.post('/api/v1/account/device-access/:id/revoke', async (request, reply) => {
    if (!sameOrigin(request)) return reply.code(403).send();
    const principal = await deps.accounts.resolve(deps.readCookie(request) ?? '');
    if (!principal) return reply.code(401).send();
    const { id } = request.params as { id: string };
    if (!isEntityId(id) || !(await deps.access.revokeOwned(principal.authentication.accountId, id)))
      return reply.code(404).send();
    return { state: 'revoked' };
  });
  app.get('/api/v1/account/device-access/invitations/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const principal = await deps.accounts.resolve(deps.readCookie(request) ?? '');
    if (!principal) return reply.code(401).send();
    const { id } = request.params as { id: string };
    if (!isEntityId(id)) return reply.code(400).send();
    const result = await deps.access.invitationState(principal.authentication.accountId, id);
    if (!result) return reply.code(404).send();
    return result;
  });
  app.post('/api/v1/account/device-access', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!sameOrigin(request))
      return reply.code(403).send({
        error: {
          code: 'origin_mismatch',
          message: '无法核对当前网页地址，请使用 KeeCo 的 HTTPS 访问地址后重试。'
        }
      });
    const origin = new URL(`${request.protocol}://${request.host}`).origin;
    const token = deps.readCookie(request);
    const principal = token ? await deps.accounts.resolve(token) : null;
    if (!token || !principal)
      return reply
        .code(401)
        .send({ error: { code: 'web_login_required', message: '请先在 Web 登录。' } });
    const invitation = await deps.devices.createPairingInvitation({
      token,
      purpose: 'device-connect',
      ttlMs: 5 * 60 * 1000
    });
    const authorizationCode = `keeco-connect:${Buffer.from(JSON.stringify({ version: 1, origin, code: invitation.code })).toString('base64url')}`;
    return {
      authorizationCode,
      ...(origin.startsWith('https://')
        ? { qrCode: accountConnectionCard(origin, invitation.code) }
        : {}),
      invitationId: invitation.invitationId,
      expiresAt: invitation.expiresAt,
      accountId: principal.authentication.accountId,
      displayName: principal.displayName
    };
  });
  app.post('/api/v1/device-access/preview', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = z
      .object({ code: z.string().min(1).max(512) })
      .strict()
      .safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({ error: { code: 'invalid_code', message: '授权码格式无效。' } });
    const preview = await deps.access.preview(parsed.data.code);
    if (!preview)
      return reply.code(403).send({
        error: {
          code: 'authorization_unavailable',
          message: '授权码已过期、撤销或使用，请在 Web 重新授权。'
        }
      });
    return preview;
  });
  app.post('/api/v1/device-access/identity', async (request, reply) => {
    const identity = await deps.access.identity(bearer(request));
    if (!identity)
      return reply
        .code(401)
        .send({ error: { code: 'device_access_revoked', message: '设备授权已失效。' } });
    return identity;
  });
  app.post('/api/v1/device-access/revoke', async (request, reply) => {
    const parsed = z
      .object({ code: z.string().min(1).max(512).optional() })
      .strict()
      .safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send();
    if (!(await deps.access.revoke(bearer(request), parsed.data.code)))
      return reply
        .code(401)
        .send({ error: { code: 'device_access_revoked', message: '设备授权已失效。' } });
    return { revoked: true };
  });
}
