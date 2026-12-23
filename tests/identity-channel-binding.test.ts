import { messagingIdentityPolicy as identityPolicy } from '@keeco/plugins/composition/messaging-applications';
import { describe, expect, it } from 'vitest';
import {
  ChannelBindingService,
  CHANNEL_BINDING_CODE_INVALID,
  CHANNEL_IDENTITY_UNBOUND,
  InMemoryChannelBindingCodeStore,
  resolveChannelActor,
  type ChannelActor,
  type ChannelBindingAuditRecord,
  type EnterpriseChannelProvider,
  type ExternalIdentityBinding
} from '@keeco/identity';

/**
 * P19 batch 40: the channel binding plane is a fidelity port of the legacy
 * identity module (channel_binding.go / channel_access.go). Golden vectors
 * are ported from channel_binding_test.go / channel_access_test.go:
 * issue→bind round trip with single-use codes, 40-bit entropy, the
 * success/failure audit pair, and the channel-only ResolveActor policy
 * (binding authoritative; suspended tenants reject; unknown identities
 * reject unbound).
 */

class BindingRepoFake {
  bound: ExternalIdentityBinding[] = [];

  async findByOpenId(provider: EnterpriseChannelProvider, openId: string) {
    return this.bound.find((b) => b.provider === provider && b.openId === openId) ?? null;
  }

  async bind(binding: ExternalIdentityBinding) {
    this.bound = [
      ...this.bound.filter(
        (b) => !(b.provider === binding.provider && b.openId === binding.openId)
      ),
      binding
    ];
    return binding;
  }
}

class UserReaderFake {
  constructor(private readonly users: Map<string, { status: string }>) {}
  async credentialById(tenantId: string, userId: string) {
    const status = this.users.get(`${tenantId}:${userId}`);
    return status === undefined ? null : { userId, tenantId, status: status.status };
  }
}

class TenantReaderFake {
  constructor(private readonly status: string | null) {}
  async getById(tenantId: string) {
    return this.status === null ? null : { id: tenantId, status: this.status };
  }
}

class AuditFake {
  readonly records: ChannelBindingAuditRecord[] = [];
  async record(entry: ChannelBindingAuditRecord) {
    this.records.push(entry);
  }
}

const ACTIVE_USER = new UserReaderFake(new Map([['tenant-1:user-1', { status: 'active' }]]));
const OWNER: ChannelActor = { tenantId: 'tenant-1', userId: 'user-1' };

describe('channel binding service — legacy fidelity', () => {
  it('pins codes to an active installation and rejects old codes after reactivation', async () => {
    let enabled = false,
      version = 1;
    const bindings = new BindingRepoFake(),
      audit = new AuditFake();
    const service = new ChannelBindingService({
      identityPolicy,
      codes: new InMemoryChannelBindingCodeStore(),
      bindings,
      users: ACTIVE_USER,
      audit,
      captureInstallation: async () => {
        if (!enabled) throw CHANNEL_BINDING_CODE_INVALID;
        const captured = version;
        return Object.assign(
          async () => {
            if (!enabled || captured !== version) throw CHANNEL_BINDING_CODE_INVALID;
          },
          { key: String(captured) }
        );
      }
    });
    await expect(service.issue(OWNER, 'telegram')).rejects.toBe(CHANNEL_BINDING_CODE_INVALID);
    enabled = true;
    const old = await service.issue(OWNER, 'telegram');
    enabled = false;
    await expect(service.bind('telegram', 'tg-1', 'alice', old)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    enabled = true;
    const previous = await service.issue(OWNER, 'telegram');
    version++;
    await expect(service.bind('telegram', 'tg-1', 'alice', previous)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    const current = await service.issue(OWNER, 'telegram');
    await service.bind('telegram', 'tg-1', 'alice', current, OWNER.tenantId);
    expect(bindings.bound).toHaveLength(1);
    expect(audit.records.map((record) => record.action)).toEqual([
      'identity.channel_binding.fail',
      'identity.channel_binding.fail',
      'identity.channel_binding.bind'
    ]);
  });

  it('rechecks callback authority after resolving the code owner and never writes a stale binding', async () => {
    const bindings = new BindingRepoFake();
    const service = new ChannelBindingService({
      identityPolicy,
      codes: new InMemoryChannelBindingCodeStore(),
      bindings,
      users: ACTIVE_USER
    });
    const code = await service.issue(OWNER, 'telegram');
    await expect(
      service.bind('telegram', 'tg-1', 'alice', code, OWNER.tenantId, async () => {
        throw new Error('rotated');
      })
    ).rejects.toBe(CHANNEL_BINDING_CODE_INVALID);
    expect(bindings.bound).toHaveLength(0);
  });

  it('issues and binds in one round trip; the code is single-use', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const bindings = new BindingRepoFake();
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings,
      users: ACTIVE_USER
    });
    const code = await service.issue(OWNER, 'telegram');
    expect(code).toMatch(/^[0-9a-f]{10}$/);
    await service.bind('telegram', 'tg-4242', 'alice', code);
    expect(bindings.bound).toHaveLength(1);
    expect(bindings.bound[0]).toMatchObject({
      openId: 'tg-4242',
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'telegram',
      displayNameSnapshot: 'alice'
    });
    await expect(service.bind('telegram', 'tg-other', 'bob', code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
  });

  it('rejects code issuance for enterprise providers', async () => {
    const service = new ChannelBindingService({
      identityPolicy,
      codes: new InMemoryChannelBindingCodeStore(),
      bindings: new BindingRepoFake(),
      users: ACTIVE_USER
    });
    await expect(service.issue({ tenantId: 't', userId: 'u' }, 'feishu')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
  });

  it('carries forty bits of entropy: 32 issued codes are distinct lowercase hex', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings: new BindingRepoFake(),
      users: ACTIVE_USER
    });
    const seen = new Set<string>();
    for (let i = 0; i < 32; i += 1) {
      const code = await service.issue({ tenantId: 't', userId: 'u' }, 'wechat');
      expect(code).toMatch(/^[0-9a-f]{10}$/);
      expect(seen.has(code)).toBe(false);
      seen.add(code);
    }
  });

  it('audits success and failure with the legacy scope rules', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const audit = new AuditFake();
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings: new BindingRepoFake(),
      users: ACTIVE_USER,
      audit
    });
    const code = await service.issue(OWNER, 'telegram');
    await service.bind('telegram', 'tg-4242', 'alice', code);
    await expect(service.bind('telegram', 'tg-4242', 'alice', '0000000000')).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    expect(audit.records).toHaveLength(2);
    const success = audit.records[0]!;
    const failure = audit.records[1]!;
    expect(success).toMatchObject({
      action: 'identity.channel_binding.bind',
      resourceType: 'channel_binding',
      tenantId: 'tenant-1',
      actorUserId: 'user-1'
    });
    expect(failure).toMatchObject({
      action: 'identity.channel_binding.fail',
      resourceId: 'telegram:tg-4242'
    });
    // A claim failure leaves the platform scope: no tenant/actor on the record.
    expect(failure['tenantId']).toBeUndefined();
    expect(failure['actorUserId']).toBeUndefined();
  });

  it('rejects binds for deactivated issuing users but still audits scoped', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const audit = new AuditFake();
    const deactivated = new UserReaderFake(
      new Map([['tenant-1:user-1', { status: 'deactivated' }]])
    );
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings: new BindingRepoFake(),
      users: deactivated,
      audit
    });
    const code = await service.issue(OWNER, 'telegram');
    await expect(service.bind('telegram', 'tg-4242', 'alice', code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    expect(audit.records).toHaveLength(1);
    expect(audit.records[0]).toMatchObject({
      action: 'identity.channel_binding.fail',
      tenantId: 'tenant-1',
      actorUserId: 'user-1'
    });
  });

  it('validates the legacy field bounds', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings: new BindingRepoFake(),
      users: ACTIVE_USER
    });
    const code = await service.issue(OWNER, 'telegram');
    await expect(service.bind('telegram', '', 'alice', code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(service.bind('telegram', 'x'.repeat(257), 'alice', code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(service.bind('telegram', 'tg-1', 'alice', 'y'.repeat(33))).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(service.bind('telegram', 'tg-1', 'a'.repeat(257), code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await expect(service.bind('feishu', 'tg-1', 'alice', code)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
  });

  it('a re-issue replaces the previous in-flight code for the provider', async () => {
    const codes = new InMemoryChannelBindingCodeStore();
    const service = new ChannelBindingService({
      identityPolicy,
      codes,
      bindings: new BindingRepoFake(),
      users: ACTIVE_USER
    });
    const first = await service.issue(OWNER, 'telegram');
    const second = await service.issue(OWNER, 'telegram');
    expect(second).not.toBe(first);
    await expect(service.bind('telegram', 'tg-4242', 'alice', first)).rejects.toBe(
      CHANNEL_BINDING_CODE_INVALID
    );
    await service.bind('telegram', 'tg-4242', 'alice', second);
  });
});

describe('channel identity access — legacy fidelity', () => {
  it('resolves channel-only providers by the durable binding', async () => {
    const bindings = new BindingRepoFake();
    await bindings.bind({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'telegram',
      openId: 'tg-4242',
      displayNameSnapshot: 'alice',
      boundAt: new Date()
    });
    const access = {
      identityPolicy,
      bindings,
      users: ACTIVE_USER,
      tenants: new TenantReaderFake('active')
    };
    await expect(resolveChannelActor(access, 'telegram', 'telegram', 'tg-4242')).resolves.toEqual({
      tenantId: 'tenant-1',
      userId: 'user-1'
    });
    await expect(resolveChannelActor(access, 'telegram', 'telegram', 'unknown')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
  });

  it('rejects suspended tenants and inactive users as unbound', async () => {
    const bindings = new BindingRepoFake();
    await bindings.bind({
      tenantId: 'tenant-1',
      userId: 'user-1',
      provider: 'telegram',
      openId: 'tg-4242',
      displayNameSnapshot: 'alice',
      boundAt: new Date()
    });
    await expect(
      resolveChannelActor(
        {
          identityPolicy,
          bindings,
          users: ACTIVE_USER,
          tenants: new TenantReaderFake('suspended')
        },
        'telegram',
        'telegram',
        'tg-4242'
      )
    ).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
    await expect(
      resolveChannelActor(
        {
          identityPolicy,
          bindings,
          users: new UserReaderFake(new Map([['tenant-1:user-1', { status: 'deactivated' }]])),
          tenants: new TenantReaderFake('active')
        },
        'telegram',
        'telegram',
        'tg-4242'
      )
    ).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
  });

  it('resolves enterprise providers through the enabled corp tenant and refuses unscoped Feishu identities', async () => {
    const bindings = new BindingRepoFake();
    await bindings.bind({
      tenantId: 'tenant-9',
      userId: 'user-9',
      provider: 'dingtalk',
      openId: 'ou-x',
      displayNameSnapshot: 'bob',
      boundAt: new Date()
    });
    const enterprise = {
      tenantByEnabledProviderCorpId: async (provider: string, corpId: string) =>
        ['dingtalk', 'feishu'].includes(provider) && corpId === 'corp-1'
          ? { id: 'tenant-9', status: 'active' }
          : null
    };
    const users = new UserReaderFake(new Map([['tenant-9:user-9', { status: 'active' }]]));
    await expect(
      resolveChannelActor(
        { identityPolicy, bindings, users, tenants: new TenantReaderFake('active'), enterprise },
        'dingtalk',
        'corp-1',
        'ou-x'
      )
    ).resolves.toEqual({ tenantId: 'tenant-9', userId: 'user-9' });
    // A binding from another tenant is unbound; a missing corp tenant too.
    await expect(
      resolveChannelActor(
        { identityPolicy, bindings, users, tenants: new TenantReaderFake('active'), enterprise },
        'dingtalk',
        'corp-other',
        'ou-x'
      )
    ).rejects.toBe(CHANNEL_IDENTITY_UNBOUND);
    await bindings.bind({ ...bindings.bound[0]!, provider: 'feishu' });
    const access = {
      identityPolicy,
      bindings,
      users,
      tenants: new TenantReaderFake('active'),
      enterprise
    };
    await expect(resolveChannelActor(access, 'feishu', 'corp-1', 'ou-x')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
    await expect(resolveChannelActor(access, 'feishu', 'corp-1', 'ou-x', 'cli')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
  });
  it('requires the registered client identity and never falls back to a tenant-only match', async () => {
    const access = {
      identityPolicy: () => 'enterprise-client' as const,
      bindings: new BindingRepoFake(),
      users: new UserReaderFake(new Map()),
      tenants: new TenantReaderFake('active'),
      enterprise: {
        tenantByEnabledProviderCorpId: async () => {
          throw new Error('unexpected fallback');
        },
        clientMember: async (...args: string[]) =>
          args.join('/') === 'new-channel/org/app/person'
            ? { tenantId: 'tenant', userId: 'member' }
            : null
      }
    };
    await expect(
      resolveChannelActor(access, 'new-channel', 'org', 'person', 'app')
    ).resolves.toEqual({ tenantId: 'tenant', userId: 'member' });
    await expect(resolveChannelActor(access, 'new-channel', 'org', 'person', 'other')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
    await expect(resolveChannelActor(access, 'new-channel', 'org', 'person')).rejects.toBe(
      CHANNEL_IDENTITY_UNBOUND
    );
  });
});
