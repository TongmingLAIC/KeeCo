import { createServer } from 'node:http';
import { once } from 'node:events';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { SafeWebTransport, WebSearchError } from '@keeco/websearch';
import { credentialKey, InMemoryCredentialStore } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { configSchema } from '@keeco/config';
import {
  capabilitySubmission,
  CommunityError,
  LinkeeCommunity
} from '@keeco/plugins/linkee-community';
import { registerCommunityPluginCatalog } from '../apps/api/src/community-plugin-catalog.js';

function mockVerifiedBrowsing(service: LinkeeCommunity) {
  const status = service.status.bind(service);
  vi.spyOn(service, 'status').mockImplementation(async (actor) => ({
    ...(await status(actor, false)),
    account: { id: newEntityId(), username: 'reader' },
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    authorization: { state: 'verified', canPublish: false, scopes: [] }
  }));
}

it('reads only the configured source with catalog permission and builds links on its public origin', async () => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url?.includes('locale=zh-CN'))
      return res.writeHead(302, { location: '/unexpected' }).end();
    const items = [
      {
        id: 'plugin/a',
        kind: 'plugin',
        name: 'Community plugin',
        summary: 'An example',
        sourceUrl: 'https://untrusted.invalid'
      },
      ...[
        ['mcp-a', 'plugin', 'mcp'],
        ['skill-a', 'skill', 'native'],
        ['agent-a', 'agent', 'agent']
      ].map(([id, kind, protocol]) => ({ id, name: id, kind, protocol, summary: '' }))
    ];
    const params = new URL(req.url!, 'http://localhost').searchParams;
    res.end(
      JSON.stringify(params.get('hub') === 'skills' ? { items, total: items.length } : items)
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  const app = Fastify();
  try {
    const service = new LinkeeCommunity(
      { origin: 'http://127.0.0.1:' + address.port, publicOrigin: 'https://example.org' },
      null,
      new AbortController().signal
    );
    app.addHook('onClose', () => service.close());
    registerCommunityPluginCatalog(app, async (req) => {
      if (!req.headers.authorization) throw new CommunityError(401, 'Sign in');
      if (req.headers.authorization !== 'reader') return null;
      return { service, actor: { tenantId: 'tenant', subjectId: 'reader', subjectKind: 'user' } };
    });
    const url = '/api/v1/plugins/markets/community';
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers: { authorization: 'denied' } })).statusCode).toBe(403);
    expect(requests).toEqual([]);
    const read = () =>
      app.inject({ url: url + '?locale=en', headers: { authorization: 'reader' } });
    expect((await read()).statusCode).toBe(403);
    expect(requests).toEqual([]);
    mockVerifiedBrowsing(service);
    const response = await read();
    expect(response.json()).toMatchObject({
      configured: true,
      plugins: [
        { id: 'plugin/a', detailUrl: 'https://example.org/hub/plugins/detail?id=plugin%2Fa' },
        { id: 'mcp-a', detailUrl: 'https://example.org/hub/plugins/detail?id=mcp-a' }
      ]
    });
    expect(requests[0]).toBe('/api/capabilities?hub=capabilities&locale=en&sort=default');
    const paged = await app.inject({
      url: url + '?locale=en&limit=1&offset=1',
      headers: { authorization: 'reader' }
    });
    expect(paged.json()).toEqual({
      configured: true,
      total: 2,
      plugins: [expect.objectContaining({ id: 'mcp-a' })]
    });
    for (const [category, hub, detailPath, id] of [
      ['agents', 'agents', 'agents', 'agent-a'],
      ['skills', 'skills', 'skills', 'skill-a'],
      ['mcp', 'capabilities', 'mcps', 'mcp-a']
    ]) {
      const filtered = await app.inject({
        url: url + '?locale=en&category=' + category,
        headers: { authorization: 'reader' }
      });
      expect(filtered.statusCode).toBe(200);
      expect(filtered.json().plugins).toEqual([
        expect.objectContaining({
          id,
          detailUrl: `https://example.org/hub/${detailPath}/detail?id=${id}`
        })
      ]);
      const params = new URL(requests.at(-1)!, 'http://localhost').searchParams;
      expect(params.get('hub')).toBe(hub);
      if (category === 'skills') {
        // Pure hubs page at the source instead of reading the whole catalog.
        expect(requests.at(-1)).toContain('limit=200');
        expect(requests.at(-1)).not.toContain('offset');
      }
      if (category === 'mcp')
        expect(Object.fromEntries(params)).toMatchObject({ kind: 'plugin', protocol: 'mcp' });
    }
    expect(
      (await app.inject({ url: url + '?category=invalid', headers: { authorization: 'reader' } }))
        .statusCode
    ).toBe(400);
    expect((await app.inject({ url, headers: { authorization: 'reader' } })).statusCode).toBe(502);
    expect(requests).toHaveLength(6);
  } finally {
    await app.close();
    await new Promise<void>((done, reject) =>
      server.close((error) => (error ? reject(error) : done()))
    );
  }
});
it('rejects credentials or a path in either community origin', () => {
  for (const key of ['origin', 'publicOrigin', 'publishOrigin']) {
    for (const value of ['https://reader:password@example.org', 'https://example.org/path']) {
      expect(
        configSchema.safeParse({ pluginCommunity: { origin: 'https://example.org', [key]: value } })
          .success
      ).toBe(false);
    }
  }
});

const primary = 'https://linkee.ac.cn';
const backup = 'https://linkee.tlaic.ac.cn';
const primaryOps = 'https://ops.linkee.ac.cn';
const backupOps = 'https://ops.linkee.tlaic.ac.cn';

it('reads the alternate official catalog on connection failure and links to the site that answered', async () => {
  const calls: string[] = [];
  const actor = { tenantId: newEntityId(), subjectId: newEntityId() };
  const service = new LinkeeCommunity({ origin: primary }, null, new AbortController().signal);
  mockVerifiedBrowsing(service);
  const request = vi
    .spyOn(SafeWebTransport.prototype, 'request')
    .mockImplementation(async ({ url }) => {
      const parsed = new URL(url);
      calls.push(parsed.origin);
      expect(parsed.searchParams.get('q')).toBe('sample');
      if (parsed.origin === primary)
        throw new WebSearchError('upstream_error', 'connection_failed');
      return {
        statusCode: 200,
        finalUrl: url,
        body: Buffer.from(
          JSON.stringify([{ id: 's', name: 'sample', kind: 'skill', summary: 'sample skill' }])
        ),
        contentType: 'application/json',
        truncated: false,
        revalidate: async () => {}
      };
    });
  try {
    const query = { category: 'skills', locale: 'en', q: 'sample' } as const;
    expect(await service.search(actor, query)).toMatchObject({
      items: [{ detailUrl: backup + '/hub/skills/detail?id=s' }]
    });
    expect(calls).toEqual([primary, backup]);
    request.mockClear().mockRejectedValue(new WebSearchError('policy_denied', 'acl_denied'));
    await expect(service.search(actor, query)).rejects.toMatchObject({ status: 502 });
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
    await service.close();
  }
});

it('returns the rejecting issuer’s settings page without creating a pending authorization', async () => {
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' } as const;
  const service = new LinkeeCommunity(
    { origin: primary },
    new InMemoryCredentialStore(),
    new AbortController().signal
  );
  const app = Fastify();
  app.addHook('onClose', () => service.close());
  registerCommunityPluginCatalog(app, async () => ({ actor, service }));
  const remote = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const { origin } = new URL(String(input));
    return new Response(null, { status: origin === primaryOps ? 404 : 403 });
  });
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/linkee-community/authorize'
    });
    expect(response.statusCode, response.body).toBe(403);
    expect(response.json()).toMatchObject({
      error: { code: 'community_identity_untrusted' },
      settingsUrl: backupOps + '/admin/publish/tokens'
    });
    expect(await service.status(actor)).toMatchObject({
      account: null,
      authorizationRequest: null
    });
  } finally {
    remote.mockRestore();
    await app.close();
  }
});

it('automatically selects an available issuer, isolates pending requests and resumes signed grants after restart', async () => {
  const vault = new InMemoryCredentialStore();
  const actor = { tenantId: newEntityId(), subjectId: newEntityId() };
  const service = new LinkeeCommunity({ origin: primary }, vault, new AbortController().signal);
  const restarted = new LinkeeCommunity({ origin: primary }, vault, new AbortController().signal);
  const user = { id: newEntityId(), username: 'author' };
  const connectionId = newEntityId();
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  let decision = 'pending';
  let verifiedUser = user;
  let offline = false;
  const startedTokens = new Set<string>();
  let secret = '';
  let signer = '';
  const calls: string[] = [];
  const remote = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.href);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname.endsWith('/authorization')) {
      expect(startedTokens.has(body.token)).toBe(false);
      startedTokens.add(body.token);
    }
    if (url.origin === primaryOps || offline) return new Response(null, { status: 503 });
    if (url.pathname.endsWith('/authorization')) {
      secret = body.token;
      signer = body.identityKey;
      expect(body.grantType).toBe('authorization_request');
      return Response.json({ requestId: 'request_' + 'b'.repeat(64), expiresAt });
    }
    if (url.pathname.endsWith('/token')) {
      expect(body.identityKey).toBe(signer);
      if (body.grantType === 'device_authorization') {
        expect(body.token).toBe(secret);
        if (decision === 'denied') return new Response(null, { status: 403 });
        if (decision === 'expired') return new Response(null, { status: 410 });
        if (decision === 'pending') return Response.json({ pending: true });
      }
      return Response.json({
        connectionId,
        user,
        expiresAt,
        accessExpiresAt: expiresAt,
        accessToken: 'lkaccess_' + 'c'.repeat(64),
        refreshToken: 'lkrefresh_' + 'd'.repeat(64)
      });
    }
    if (url.pathname.endsWith('/capabilities')) {
      expect(body).not.toHaveProperty('expectedPublisherId');
      return Response.json({ id: newEntityId(), reviewStatus: 'pending' });
    }
    if (url.pathname.endsWith('/identity'))
      return Response.json({
        user: verifiedUser,
        canPublish: true,
        token: { scopes: ['skills:publish'] }
      });
    return Response.json({ ok: true });
  });
  try {
    const ticket = await service.beginAuthorization(actor);
    if (!('url' in ticket)) throw new Error('expected a pending authorization request');
    expect(new URL(ticket.url).origin).toBe(backupOps);
    expect(calls).toEqual([
      primaryOps + '/api/keeco/authorization',
      backupOps + '/api/keeco/authorization'
    ]);
    expect(await restarted.beginAuthorization(actor)).toEqual(ticket);
    expect(calls).toHaveLength(2);
    expect(await service.status({ ...actor, subjectId: newEntityId() })).toMatchObject({
      account: null,
      authorizationRequest: null
    });
    expect(await service.status({ ...actor, tenantId: newEntityId() })).toMatchObject({
      account: null,
      authorizationRequest: null
    });
    const pending = await restarted.status(actor);
    expect(pending).toMatchObject({ account: null, authorizationRequest: ticket });
    expect(JSON.stringify(pending)).not.toContain(secret);
    decision = 'denied';
    expect(await restarted.status(actor)).toMatchObject({
      account: null,
      authorizationNotice: 'denied',
      authorizationRequest: null
    });
    await service.beginAuthorization(actor);
    decision = 'expired';
    expect(await service.status(actor)).toMatchObject({
      authorizationNotice: 'expired',
      authorizationRequest: null
    });
    await service.beginAuthorization(actor);
    decision = 'approved';
    const connected = await restarted.status(actor);
    expect(connected).toMatchObject({
      account: user,
      authorization: { state: 'verified', scopes: ['skills:publish'] },
      settingsUrl: backupOps + '/admin/publish/tokens',
      submissionsUrl: backupOps + '/admin/publish/mine?face=personal',
      authorizationNotice: null
    });
    expect(JSON.stringify(connected)).not.toMatch(/lkdevice_|lkaccess_|lkrefresh_/);
    await expect(restarted.requireMarketAuthorization(actor)).resolves.toBeUndefined();
    verifiedUser = { ...user, username: 'updated author' };
    expect((await restarted.status(actor)).account).toEqual(verifiedUser);
    verifiedUser = { ...user, id: newEntityId() };
    const unverified = await service.status(actor);
    expect(unverified.authorization).toEqual({ state: 'unavailable' });
    expect(unverified).not.toHaveProperty('submissionsUrl');
    await expect(service.requireMarketAuthorization(actor)).rejects.toMatchObject({ status: 403 });
    offline = true;
    expect((await service.status(actor)).account).toEqual(user);
    offline = false;
    await expect(
      service.publish(actor, '/api/keeco/skills', {}, newEntityId())
    ).rejects.toMatchObject({ status: 409 });
    await service.rotate(actor);
    const draft = {
      kind: 'plugin',
      key: 'demo.plugin',
      name: 'Demo',
      protocol: 'native',
      version: '1.0.0',
      description: '',
      summary: 'Demo'
    } as const;
    expect(capabilitySubmission.safeParse(draft).success).toBe(false);
    await expect(
      service.submitCapability(actor, { ...draft, expectedPublisherId: newEntityId() })
    ).rejects.toMatchObject({ status: 409 });
    expect(calls).not.toContain(backupOps + '/api/keeco/capabilities');
    await expect(
      service.submitCapability(actor, { ...draft, expectedPublisherId: user.id })
    ).resolves.toMatchObject({ reviewStatus: 'pending' });
    offline = true;
    expect((await service.disconnect(actor)).account).toBeNull();
    await service.close();
    calls.length = 0;
    offline = false;
    expect((await restarted.status(actor)).account).toBeNull();
    await expect(restarted.requireMarketAuthorization(actor)).rejects.toMatchObject({
      status: 403
    });
    await vi.waitFor(() => expect(calls).toContain(backupOps + '/api/keeco/revoke'));
    expect((await service.status(actor)).account).toBeNull();
  } finally {
    remote.mockRestore();
    await service.close();
    await restarted.close();
  }
});

it('exchanges an approved grant directly after a 409 conflict', async () => {
  const vault = new InMemoryCredentialStore();
  const actor = { tenantId: newEntityId(), subjectId: newEntityId() };
  const service = new LinkeeCommunity({ origin: primary }, vault, new AbortController().signal);
  const user = { id: newEntityId(), username: 'author' };
  const expiresAt = new Date(Date.now() + 86400000).toISOString();
  let behavior: 'approved' | 'pending' | 'denied' | 'expired' = 'approved';
  let conflict = true;
  const remote = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.pathname.endsWith('/authorization')) {
      if (conflict) return new Response(null, { status: 409 });
      return Response.json({ requestId: 'request_' + 'e'.repeat(64), expiresAt });
    }
    if (url.pathname.endsWith('/token')) {
      if (body.grantType !== 'device_authorization') return new Response(null, { status: 403 });
      if (behavior === 'pending') {
        conflict = false;
        return Response.json({ pending: true });
      }
      if (behavior === 'denied') return new Response(null, { status: 403 });
      if (behavior === 'expired') return new Response(null, { status: 410 });
      return Response.json({
        connectionId: newEntityId(),
        user,
        expiresAt,
        accessExpiresAt: expiresAt,
        accessToken: 'lkaccess_' + 'e'.repeat(64),
        refreshToken: 'lkrefresh_' + 'e'.repeat(64)
      });
    }
    if (url.pathname.endsWith('/identity'))
      return Response.json({ user, canPublish: true, token: { scopes: ['skills:publish'] } });
    return Response.json({ ok: true });
  });
  try {
    expect(await service.beginAuthorization(actor)).toEqual({ attached: true });
    expect(await service.status(actor, false)).toMatchObject({
      account: user,
      authorizationNotice: null,
      authorizationRequest: null
    });
    behavior = 'pending';
    conflict = true;
    expect(await service.beginAuthorization(actor)).toEqual({
      url: primaryOps + '/admin/publish/tokens?keeco=request_' + 'e'.repeat(64),
      expiresAt
    });
    await service.disconnect(actor);
    behavior = 'expired';
    conflict = true;
    await expect(service.beginAuthorization(actor)).rejects.toMatchObject({ status: 410 });
    expect(await service.status(actor, false)).toMatchObject({
      account: null,
      authorizationNotice: 'expired',
      authorizationRequest: null
    });
    await service.disconnect(actor);
    behavior = 'denied';
    await expect(service.beginAuthorization(actor)).rejects.toMatchObject({ status: 403 });
    expect(await service.status(actor, false)).toMatchObject({ authorizationNotice: 'denied' });
  } finally {
    remote.mockRestore();
    await service.close();
  }
});

it('uses only Linkee credentials and accepts only session-scoped authorization requests', async () => {
  const vault = new InMemoryCredentialStore(),
    actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const service = new LinkeeCommunity({ origin: primary }, vault, new AbortController().signal);
  const api = Fastify();
  registerCommunityPluginCatalog(api, async (req) =>
    req.headers.authorization === 'owner' ? { actor, service } : null
  );
  const user = { id: newEntityId(), username: 'existing' };
  const expiry = new Date(Date.now() + 86400000).toISOString();
  const authorization = {
    origin: primaryOps,
    seed: 'test-seed',
    session: {
      connectionId: newEntityId(),
      user,
      expiresAt: expiry,
      accessExpiresAt: expiry,
      accessToken: 'lkaccess_' + 'a'.repeat(64),
      refreshToken: 'lkrefresh_' + 'a'.repeat(64)
    }
  };
  await vault.modifyRecord(
    actor.tenantId,
    credentialKey('lingji-community', actor.subjectId),
    () => authorization
  );
  const remote = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () =>
      Response.json({ user, token: { scopes: [] }, canPublish: false })
    );
  try {
    const path = '/api/v1/linkee-community';
    const headers = { authorization: 'owner' };
    const disconnected = await api.inject({ url: path, headers });
    expect(disconnected.statusCode).toBe(200);
    expect(disconnected.json()).toMatchObject({
      account: null,
      authorization: { state: 'unchecked' }
    });
    expect(remote).not.toHaveBeenCalled();
    const retiredPath = '/api/v1/lingji-community';
    expect((await api.inject({ url: retiredPath, headers })).statusCode).toBe(404);
    for (const endpoint of ['authorize', 'rotate', 'disconnect', 'contributions'])
      expect(
        (await api.inject({ method: 'POST', url: `${retiredPath}/${endpoint}`, headers }))
          .statusCode
      ).toBe(404);
    await vault.modifyRecord(
      actor.tenantId,
      credentialKey('linkee-community', actor.subjectId),
      () => authorization
    );
    const connected = await api.inject({ url: path, headers });
    expect(connected.statusCode).toBe(200);
    expect(connected.json()).toMatchObject({
      account: user,
      authorization: { state: 'verified', canPublish: false }
    });
    const url = `${path}/authorize`;
    expect((await api.inject({ method: 'POST', url, payload: {} })).statusCode).toBe(403);
    expect(
      (await api.inject({ method: 'POST', url, headers, payload: { site: 'backup', code: 'x' } }))
        .statusCode
    ).toBe(400);
    for (const path of ['pair', 'identity'])
      expect(
        (
          await api.inject({
            method: 'POST',
            url: '/api/v1/linkee-community/' + path,
            headers: { authorization: 'owner' },
            payload: {}
          })
        ).statusCode
      ).toBe(404);
  } finally {
    remote.mockRestore();
    await api.close();
    await service.close();
  }
});
