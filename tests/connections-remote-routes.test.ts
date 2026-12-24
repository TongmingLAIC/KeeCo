import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Decision, Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { AuthMethodError, ConnectionInvokeError, EgressError } from '@keeco/connections';
import {
  registerConnectionsV1Routes,
  type ConnectionsV1Options
} from '../apps/api/src/connections-v1.js';

/**
 * §7.5 设备远端调用面的路由门禁（裸 Fastify + 结构替身）：远端路由只对
 * `device` 主体开放，401/403/503 三道门都要在触达 remoteFace 之前落下；
 * 远端面的调用错误按调用错误码映射 HTTP 状态。云端组合根在 remoteFace
 * 内部完成 workspace.access 判定与设备归属映射，这里钉住的是路由层
 * 不越权、不吞错、不改写远端结果。
 */

const accountPrincipal: Principal = {
  kind: 'account',
  accountId: 'account-1',
  scope: { tenantId: 'tenant-1', userId: 'user-1' },
  proof: { kind: 'session', sessionId: 'session-1' }
};

const devicePrincipal: Principal = {
  kind: 'device',
  deviceId: 'device-1',
  onBehalfOf: { kind: 'account', accountId: 'account-1' },
  proof: { kind: 'device', keyId: 'key-1', verifiedBy: 'device-trust' }
};

function allowDecision(): Decision {
  return {
    effect: 'allow',
    decisionId: newEntityId(),
    policyVersion: 'v1',
    expiresAt: null,
    obligations: []
  };
}

const remoteCatalog = [
  { connectionId: 'conn-gh', providerId: 'github', label: 'GitHub 企业' },
  { connectionId: 'conn-fs', providerId: 'feishu', label: '飞书' }
];

type RemoteFace = NonNullable<ConnectionsV1Options['remoteFace']>;
function invokeOutcome(): Awaited<ReturnType<RemoteFace['invoke']>> {
  return {
    outcome: 'succeeded' as const,
    output: { items: ['pr-1'] },
    connection: {
      connectionId: 'conn-gh',
      providerId: 'github',
      appId: null,
      externalAccountId: null,
      authMethod: 'device-code',
      grantedScopes: ['repo'],
      enabledOperations: [],
      status: 'active',
      credentialRevision: 1,
      expiresAt: null
    },
    decision: allowDecision()
  };
}

describe('connections remote routes (§7.5)', () => {
  let app: FastifyInstance;
  let principal: Principal | null;
  let face: {
    listFor: Mock<RemoteFace['listFor']>;
    invoke: Mock<RemoteFace['invoke']>;
  } | null;

  function build(options: { remoteFace?: boolean } = {}) {
    app = Fastify({ logger: false });
    registerConnectionsV1Routes(app, {
      connections: null,
      principalOf: () => principal,
      ...(options.remoteFace === false ? {} : { remoteFace: face })
    });
    return app;
  }

  beforeEach(() => {
    principal = null;
    face = {
      listFor: vi.fn(async () => remoteCatalog),
      invoke: vi.fn(async () => invokeOutcome())
    };
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  describe('GET /api/v1/connections/remote', () => {
    it('refuses unauthenticated callers with 401', async () => {
      build();
      const response = await app.inject({ method: 'GET', url: '/api/v1/connections/remote' });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'unauthenticated' } });
      expect(face!.listFor).not.toHaveBeenCalled();
    });

    it('refuses account principals: the remote face is device-credential only', async () => {
      principal = accountPrincipal;
      build();
      const response = await app.inject({ method: 'GET', url: '/api/v1/connections/remote' });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: 'principal_unsupported' } });
      expect(face!.listFor).not.toHaveBeenCalled();
    });

    it('reports 503 honestly when the host has no remote face', async () => {
      principal = devicePrincipal;
      build({ remoteFace: false });
      const response = await app.inject({ method: 'GET', url: '/api/v1/connections/remote' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'remote_face_unavailable' } });
    });

    it('lists the remote catalog for a device principal', async () => {
      principal = devicePrincipal;
      build();
      const response = await app.inject({ method: 'GET', url: '/api/v1/connections/remote' });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ connections: remoteCatalog });
      expect(face!.listFor).toHaveBeenCalledWith(devicePrincipal);
    });

    it('filters the catalog by providerId without calling the face twice', async () => {
      principal = devicePrincipal;
      build();
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/connections/remote?providerId=feishu'
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        connections: [{ connectionId: 'conn-fs', providerId: 'feishu', label: '飞书' }]
      });
      expect(face!.listFor).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /api/v1/connections/remote/invoke', () => {
    const body = {
      connectorId: 'github-repos',
      connectionId: 'conn-gh',
      operationId: 'repos.list',
      input: { owner: 'keeco' }
    };

    it('refuses unauthenticated callers with 401', async () => {
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: body
      });
      expect(response.statusCode).toBe(401);
      expect(face!.invoke).not.toHaveBeenCalled();
    });

    it('refuses account principals with 403', async () => {
      principal = accountPrincipal;
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: body
      });
      expect(response.statusCode).toBe(403);
      expect(face!.invoke).not.toHaveBeenCalled();
    });

    it('reports 503 when the host has no remote face', async () => {
      principal = devicePrincipal;
      build({ remoteFace: false });
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: body
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'remote_face_unavailable' } });
    });

    it('rejects malformed bodies with 400 before touching the face', async () => {
      principal = devicePrincipal;
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: { connectorId: 'github-repos' }
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'invalid_input' } });
      expect(face!.invoke).not.toHaveBeenCalled();
    });

    it('preserves the requesting run operation version as a constraint on the remote implementation', async () => {
      principal = devicePrincipal;
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: { ...body, operationVersion: '1.2.0' }
      });
      expect(response.statusCode).toBe(200);
      expect(face!.invoke).toHaveBeenCalledWith(devicePrincipal, {
        ...body,
        operationVersion: '1.2.0'
      });
    });

    it('passes the device principal and request verbatim and returns the outcome', async () => {
      principal = devicePrincipal;
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: body
      });
      expect(response.statusCode).toBe(200);
      expect(face!.invoke).toHaveBeenCalledWith(devicePrincipal, {
        connectorId: 'github-repos',
        connectionId: 'conn-gh',
        operationId: 'repos.list',
        input: { owner: 'keeco' }
      });
      const payload = response.json();
      expect(payload.outcome).toBe('succeeded');
      expect(payload.output).toEqual({ items: ['pr-1'] });
      expect(payload.connection).toMatchObject({ connectionId: 'conn-gh' });
      expect(payload.decision).toMatchObject({ effect: 'allow' });
    });

    it.each([
      ['connector_unknown', 404],
      ['connection_required', 409],
      ['connection_forbidden', 403],
      ['connection_reauth', 409],
      ['authorization_refused', 403],
      ['authorization_offline', 503],
      ['connector_invocation_failed', 502]
    ] as const)(
      'maps remote %s to HTTP %s without paraphrasing the reason',
      async (code, status) => {
        principal = devicePrincipal;
        face!.invoke = vi.fn(async () => {
          throw new ConnectionInvokeError(code, `远端报告：${code}`);
        });
        build();
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/connections/remote/invoke',
          payload: body
        });
        expect(response.statusCode).toBe(status);
        expect(response.json()).toEqual({
          error: { code, message: `远端报告：${code}` }
        });
      }
    );

    it('lets unexpected face failures surface as 500 instead of swallowing them', async () => {
      principal = devicePrincipal;
      face!.invoke = vi.fn(async () => {
        throw new Error('组合根内部错误');
      });
      build();
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/remote/invoke',
        payload: body
      });
      expect(response.statusCode).toBe(500);
    });
  });

  describe('POST /api/v1/connections/attempts auth-method failures', () => {
    async function injectBegin(error: AuthMethodError | EgressError) {
      principal = accountPrincipal;
      const begin = vi.fn(async () => {
        throw error;
      });
      app = Fastify({ logger: false });
      registerConnectionsV1Routes(app, {
        connections: {
          auth: { begin, view: vi.fn() },
          management: { authorizeBegin: vi.fn(async () => {}) }
        } as unknown as ConnectionsV1Options['connections'],
        principalOf: () => principal
      });
      return app.inject({
        method: 'POST',
        url: '/api/v1/connections/attempts',
        payload: { providerId: 'github', requestedScopes: [] }
      });
    }

    it('maps a rejected auth method to an actionable 400 with its stable code', async () => {
      const response = await injectBegin(
        new AuthMethodError('token_exchange_Not Found', '令牌端点返回 404')
      );
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: 'token_exchange_Not Found' } });
    });

    it('maps a retryable transport failure to 503', async () => {
      const response = await injectBegin(
        new AuthMethodError('token_exchange_unavailable', '令牌端点暂不可用，请稍后重试', true)
      );
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'token_exchange_unavailable' } });
    });

    it.each([
      ['egress_request_failed', 502, 'egress_request_failed'],
      ['egress_audit_failed', 503, 'egress_audit_failed'],
      ['egress_origin_refused', 403, 'authorization_egress_refused']
    ] as const)('reports %s without exposing upstream details', async (reason, status, code) => {
      const response = await injectBegin(new EgressError(reason, 'private transport details'));
      expect(response.statusCode).toBe(status);
      expect(response.json()).toMatchObject({ error: { code } });
      expect(response.body).not.toContain('private transport details');
    });
  });
});
