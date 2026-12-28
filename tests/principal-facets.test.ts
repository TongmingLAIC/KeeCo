import { describe, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import type { IncomingRequestFacts, Principal } from '@keeco/contracts';
import {
  AccountPrincipalFacet,
  runPrincipalOf,
  createCompositePrincipalPlugin,
  createDevicePrincipalPlugin,
  DevicePrincipalFacet,
  LocalOwnerPrincipalFacet,
  TRUSTED_HOST_CHANNEL_HEADER,
  type DeviceCredentialAuthority,
  type LocalOwnerFacts
} from '@keeco/identity';
import { PrincipalHost, requestHeader } from '@keeco/identity';

function requestOf(overrides: Partial<IncomingRequestFacts> = {}): IncomingRequestFacts {
  return {
    url: '/api/v1/me',
    method: 'GET',
    headers: {},
    loopback: false,
    trustedHostChannel: null,
    remoteAddress: '203.0.113.7',
    ...overrides
  };
}

const directory = {
  profile: async () => ({ displayName: '张三', email: 'zhang@example.com' }),
  memberships: async () => [
    { tenantId: 'tenant-1', tenantName: 'KeeCo', role: 'member', state: 'active' as const }
  ]
};

const accountFacts = {
  accountId: 'account-1',
  tenantId: 'tenant-1',
  userId: 'user-1',
  sessionId: 'session-1'
};

describe('PrincipalHost composite resolution (§4.1)', () => {
  it('resolves facets in composition order and stops at the first non-null principal', async () => {
    const deviceResolve = vi.fn(async () => null);
    const accountResolve = vi.fn(async () => accountFacts);
    const host = new PrincipalHost(new Context(), [
      new AccountPrincipalFacet(accountResolve, directory),
      new DevicePrincipalFacet({ resolveDevicePrincipal: deviceResolve })
    ]);
    const principal = await host.resolve(requestOf());
    expect(principal).toEqual({
      kind: 'account',
      accountId: 'account-1',
      scope: { tenantId: 'tenant-1', userId: 'user-1' },
      proof: { kind: 'session', sessionId: 'session-1' }
    });
    expect(accountResolve).toHaveBeenCalledTimes(1);
    expect(deviceResolve).not.toHaveBeenCalled();
    expect(host.kinds).toEqual(['account', 'device']);
  });

  it('falls through to the device facet when the account facet yields nothing', async () => {
    const trust: DeviceCredentialAuthority = {
      resolveDevicePrincipal: async () => ({
        deviceId: 'device-1',
        accountId: 'account-1',
        generation: 3,
        ownerUserId: 'user-1',
        expiresAt: null
      })
    };
    const host = new PrincipalHost(new Context(), [
      new AccountPrincipalFacet(async () => null, directory),
      new DevicePrincipalFacet(trust)
    ]);
    const principal = await host.resolve(
      requestOf({ headers: { authorization: 'Bearer device-key-1' } })
    );
    expect(principal).toEqual({
      kind: 'device',
      deviceId: 'device-1',
      onBehalfOf: { kind: 'account', accountId: 'account-1' },
      proof: { kind: 'device', keyId: 'device-1:3', verifiedBy: 'device-trust' }
    });
  });

  it('dispatches views by principal kind and refuses kinds it does not host', async () => {
    const host = new PrincipalHost(new Context(), [
      new AccountPrincipalFacet(async () => accountFacts, directory),
      new DevicePrincipalFacet({ resolveDevicePrincipal: async () => null })
    ]);
    const view = await host.view({
      kind: 'account',
      accountId: 'account-1',
      scope: { tenantId: 'tenant-1', userId: 'user-1' },
      proof: { kind: 'session', sessionId: 'session-1' }
    });
    expect(view).toEqual({
      kind: 'account',
      accountId: 'account-1',
      displayName: '张三',
      email: 'zhang@example.com',
      memberships: [{ tenantId: 'tenant-1', tenantName: 'KeeCo', role: 'member', state: 'active' }]
    });
    await expect(
      host.view({
        kind: 'local-owner',
        ownerId: 'owner-1',
        deviceId: 'device-1',
        scope: { tenantId: 'tenant-1', userId: 'user-1' },
        proof: { kind: 'loopback', channel: 'loopback', verifiedAt: '2026-10-30T00:00:00Z' }
      })
    ).rejects.toThrow('此宿主没有描述类型 "local-owner" 的主体 facet。');
  });

  it('exposes exactly one ctx.principal service and rejects a second registration', async () => {
    const cordis = new Context();
    const fiber = cordis.plugin(
      createCompositePrincipalPlugin([
        new AccountPrincipalFacet(async () => accountFacts, directory),
        new DevicePrincipalFacet({ resolveDevicePrincipal: async () => null })
      ])
    );
    await fiber;
    try {
      const principal = await cordis.principal.resolve(requestOf());
      expect(principal?.kind).toBe('account');
      // 第二个主体服务在插件挂载时失败：一个宿主只有唯一 ctx.principal。
      const duplicate = cordis.plugin(
        createDevicePrincipalPlugin({ trust: { resolveDevicePrincipal: async () => null } })
      );
      await expect(duplicate).rejects.toThrow();
    } finally {
      await fiber.dispose();
    }
  });
});

describe('DevicePrincipalFacet fail-closed resolution (§4.1/§7.5, I07)', () => {
  const validFacts = {
    deviceId: 'device-1',
    accountId: 'account-1',
    generation: 1,
    ownerUserId: 'user-1',
    expiresAt: null
  };

  it('derives the principal only from verified credential facts, never self-reported ids', async () => {
    const trust = vi.fn(async () => validFacts);
    const facet = new DevicePrincipalFacet({ resolveDevicePrincipal: trust });
    const principal = await facet.resolve(
      requestOf({ headers: { authorization: 'Bearer   spaced-key  ' } })
    );
    expect(trust).toHaveBeenCalledWith({ deviceKey: 'spaced-key' });
    expect(principal).toMatchObject({
      kind: 'device',
      deviceId: 'device-1',
      onBehalfOf: { kind: 'account', accountId: 'account-1' }
    });
  });

  it.each([
    ['no authorization header', {}],
    ['non-bearer scheme', { authorization: 'Basic dXNlcjpwYXNz' }],
    ['empty bearer key', { authorization: 'Bearer ' }],
    ['array header without value', { authorization: [] }]
  ])('resolves no principal when the request has %s', async (_label, headers) => {
    const trust = vi.fn(async () => validFacts);
    const facet = new DevicePrincipalFacet({ resolveDevicePrincipal: trust });
    expect(await facet.resolve(requestOf({ headers }))).toBeNull();
    expect(trust).not.toHaveBeenCalled();
  });

  it('treats unknown, blocked, and failing credential authorities identically as no principal', async () => {
    const nullTrust: DeviceCredentialAuthority = { resolveDevicePrincipal: async () => null };
    const throwingTrust: DeviceCredentialAuthority = {
      resolveDevicePrincipal: async () => {
        throw new Error('store unavailable');
      }
    };
    for (const trust of [nullTrust, throwingTrust]) {
      const facet = new DevicePrincipalFacet(trust);
      expect(
        await facet.resolve(requestOf({ headers: { authorization: 'Bearer unknown-key' } }))
      ).toBeNull();
    }
  });

  it('has no user-facing view: /api/v1/me is not available to device principals', async () => {
    const facet = new DevicePrincipalFacet({ resolveDevicePrincipal: async () => validFacts });
    const principal = await facet.resolve(
      requestOf({ headers: { authorization: 'Bearer device-key-1' } })
    );
    await expect(facet.view(principal as Principal)).rejects.toThrow(/没有面向用户的视图/);
  });

  it('reads the first value of repeated headers leniently', () => {
    expect(
      requestHeader(
        requestOf({ headers: { authorization: ['Bearer a', 'Bearer b'] } }),
        'authorization'
      )
    ).toBe('Bearer a');
    expect(requestHeader(requestOf({ headers: {} }), 'authorization')).toBeNull();
  });
});

describe('LocalOwnerPrincipalFacet trusted local channel boundary (§6)', () => {
  const ownerFacts: LocalOwnerFacts = {
    ownerId: 'owner-1',
    deviceId: 'local:workspace-1',
    deviceName: 'zhang@mac',
    scope: { tenantId: 'local-personal', userId: 'owner-1' }
  };
  const loopbackRequest = (overrides: Partial<IncomingRequestFacts> = {}): IncomingRequestFacts =>
    requestOf({ loopback: true, remoteAddress: '127.0.0.1', ...overrides });

  it('resolves the local owner for a headerless verified loopback request', async () => {
    const owner = vi.fn(async () => ownerFacts);
    const facet = new LocalOwnerPrincipalFacet(owner, async () => []);
    const principal = await facet.resolve(loopbackRequest());
    expect(principal).toEqual({
      kind: 'local-owner',
      ownerId: 'owner-1',
      deviceId: 'local:workspace-1',
      scope: { tenantId: 'local-personal', userId: 'owner-1' },
      proof: { kind: 'loopback', channel: 'loopback', verifiedAt: expect.any(String) }
    });
    expect(owner).toHaveBeenCalledTimes(1);
  });

  it('still resolves loopback with a host channel header/fact but records loopback proof only', async () => {
    const facet = new LocalOwnerPrincipalFacet(
      async () => ownerFacts,
      async () => []
    );
    // 原始头与 HTTP 层盲拷出的 trustedHostChannel 事实都未经验证：
    // 回环请求照常解析，但证明强度不得被抬高，一律只记 loopback。
    const cases: readonly Partial<IncomingRequestFacts>[] = [
      { headers: { [TRUSTED_HOST_CHANNEL_HEADER]: 'desktop-shell' } },
      { trustedHostChannel: 'desktop-shell' },
      { trustedHostChannel: '' },
      {
        headers: { [TRUSTED_HOST_CHANNEL_HEADER]: 'desktop-shell' },
        trustedHostChannel: 'desktop-shell'
      }
    ];
    for (const overrides of cases) {
      const principal = await facet.resolve(loopbackRequest(overrides));
      if (principal?.kind !== 'local-owner') throw new Error('expected a local-owner principal');
      expect(principal.proof).toEqual({
        kind: 'loopback',
        channel: 'loopback',
        verifiedAt: expect.any(String)
      });
    }
  });

  it.each([
    ['no host channel header', {}, null],
    ['forged host channel header', { [TRUSTED_HOST_CHANNEL_HEADER]: 'desktop-shell' }, null],
    ['empty host channel header', { [TRUSTED_HOST_CHANNEL_HEADER]: '' }, null],
    [
      'host wiring copied the forged header into the channel fact',
      { [TRUSTED_HOST_CHANNEL_HEADER]: 'desktop-shell' },
      'desktop-shell'
    ],
    [
      'host wiring copied an empty header into the channel fact',
      { [TRUSTED_HOST_CHANNEL_HEADER]: '' },
      ''
    ]
  ])(
    'resolves no principal for a non-loopback request with %s',
    async (_label, headers, trustedHostChannel) => {
      const owner = vi.fn(async () => ownerFacts);
      const facet = new LocalOwnerPrincipalFacet(owner, async () => []);
      const principal = await facet.resolve(
        requestOf({ headers, trustedHostChannel, loopback: false, remoteAddress: '203.0.113.7' })
      );
      expect(principal).toBeNull();
      // 拒绝只由请求事实决定：连所有者事实都不查询（fail-closed）。
      expect(owner).not.toHaveBeenCalled();
    }
  );

  it('stays anonymous before the host bootstrap produced owner facts, even on loopback', async () => {
    const facet = new LocalOwnerPrincipalFacet(
      async () => null,
      async () => []
    );
    expect(await facet.resolve(loopbackRequest())).toBeNull();
  });

  it('describes a local-owner principal from owner facts and account links', async () => {
    const accountLinks = [
      {
        linkId: 'link-1',
        accountId: 'account-9',
        displayName: '张三',
        authority: 'keeco-cloud',
        state: 'active' as const
      }
    ];
    const facet = new LocalOwnerPrincipalFacet(
      async () => ownerFacts,
      async () => accountLinks
    );
    const principal: Principal = {
      kind: 'local-owner',
      ownerId: 'owner-1',
      deviceId: 'local:workspace-1',
      scope: { tenantId: 'local-personal', userId: 'owner-1' },
      proof: { kind: 'loopback', channel: 'loopback', verifiedAt: '2026-10-30T00:00:00Z' }
    };
    await expect(facet.view(principal)).resolves.toEqual({
      kind: 'local-owner',
      ownerId: 'owner-1',
      deviceId: 'local:workspace-1',
      deviceName: 'zhang@mac',
      accountLinks
    });
  });
});

it('refuses a sealed authorization returned for a different requested run', async () => {
  const resolve = runPrincipalOf(async () => ({
    runId: 'other-run',
    delegationId: 'binding',
    initiator: {
      kind: 'account',
      accountId: 'account',
      scope: { tenantId: 'tenant', userId: 'user' },
      proof: { kind: 'session', sessionId: 'login-session' }
    },
    scope: { tenantId: 'tenant', userId: 'user' }
  }));
  expect(await resolve('requested-run')).toBeNull();
});
