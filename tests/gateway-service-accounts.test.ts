import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { DirectoryTx } from '@keeco/identity';
import {
  CURRENT_HASH_SCHEME,
  GatewayAccess,
  GatewayAuthError,
  GatewayKeyError,
  GatewayKeyService,
  GovernedGatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGatewayKeyTx,
  InMemoryGovernedKeyStore,
  hashGatewayToken,
  legacyHmacB64,
  legacySha256Hex,
  type GatewayActor,
  type GatewayApiKeyRecord,
  type GatewayKeyAuditWriter,
  type GatewayKeyTx,
  type GatewayServiceAccountAuthority,
  type GatewayServiceAccountGrant
} from '@keeco/model-gateway';

/**
 * P01c C2: governed service-account keys over the in-memory backend — the
 * contract the PostgreSQL root-run suite repeats. Invariants under test:
 * api.manage + active-account grant on every operation, owner attribution
 * (never the acting principal), subset-or-inherited scopes per dimension,
 * one key authority (governed writes land in the same store verify reads),
 * overlap rotation with the sweeper, same-transaction audit with rollback,
 * P01b handle discipline, and the three hash schemes.
 */

const TENANT = 't1';
const ACCOUNT = 'svc123456789';
const OWNER = 'owner-1';
const ACTOR: GatewayActor = { tenantId: TENANT, userId: 'admin-1' };

const clock = { now: new Date('2026-09-19T00:00:00.000Z') };
const now = (): Date => clock.now;

const grants = new Map<string, GatewayServiceAccountGrant>();
const accounts: GatewayServiceAccountAuthority = {
  async read({ tenantId, subjectId }) {
    return grants.get(`${tenantId}/${subjectId}`) ?? null;
  }
};

const managers = new Set<string>([`${TENANT}/${ACTOR.userId}`]);
const permissions = {
  async authorize({ tenantId, userId }: { tenantId: string; userId: string }) {
    return managers.has(`${tenantId}/${userId}`) ? ('allow' as const) : ('deny' as const);
  }
};

/** Liveness reader wired into the key service (the sole account check). */
const accountStatus = new Map<string, string>();
const reader = {
  async isAccountActive(tenantId: string, serviceAccountId: string) {
    return accountStatus.get(`${tenantId}/${serviceAccountId}`) !== 'disabled';
  }
};

function seedGrant(overrides: Partial<GatewayServiceAccountGrant> = {}): void {
  grants.set(`${TENANT}/${ACCOUNT}`, {
    ownerUserId: OWNER,
    scopes: ['models.read', 'models.generate'],
    endpointScope: ['/v1/chat'],
    modelScope: ['gpt-x'],
    workspaceScope: [],
    ipAllowlist: ['10.0.0.0/8'],
    ...overrides
  });
  accountStatus.set(`${TENANT}/${ACCOUNT}`, 'active');
}

function makeStack() {
  const keysStore = new InMemoryGatewayApiKeyStore();
  const keys = new GatewayKeyService(keysStore, { now, accounts: reader });
  const governedStore = new InMemoryGovernedKeyStore(keysStore);
  const audit = new InMemoryGatewayKeyAuditLog();
  const transactor = new InMemoryGatewayKeyTransactor(keysStore, audit);
  const governed = new GovernedGatewayKeyService({
    store: governedStore,
    accounts,
    permissions,
    transactor,
    audit,
    now
  });
  return { keysStore, keys, governedStore, audit, transactor, governed };
}

function keyError(code: string): (e: unknown) => boolean {
  return (e: unknown) => e instanceof GatewayKeyError && e.code === code;
}

function record(overrides: Partial<GatewayApiKeyRecord>): GatewayApiKeyRecord {
  return {
    id: 'gk_test',
    tenantId: TENANT,
    userId: null,
    name: 'imported',
    tokenPreview: 'keeco-sk-abcd…1234',
    tokenHash: '',
    scopes: {},
    status: 'active',
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now().toISOString(),
    updatedAt: now().toISOString(),
    serviceAccountId: null,
    rotationDueAt: null,
    hashScheme: CURRENT_HASH_SCHEME,
    ...overrides
  };
}

describe('governed key create (memory)', () => {
  it('inherits every grant dimension on an empty request; the key user is the grant owner, never the actor', async () => {
    seedGrant();
    const stack = makeStack();
    const { key, token } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: '  Deploy key  '
    });

    expect(token).toMatch(/^keeco-sk-[0-9a-f]{48}$/);
    expect(key.userId).toBe(OWNER);
    expect(key.userId).not.toBe(ACTOR.userId);
    expect(key.serviceAccountId).toBe(ACCOUNT);
    // Empty arrays are omitted (unrestricted); the rest carry the grant.
    expect(key.scopes).toEqual({
      names: ['models.read', 'models.generate'],
      endpoints: ['/v1/chat'],
      models: ['gpt-x'],
      ipAllowlist: ['10.0.0.0/8']
    });

    // ONE key authority: the governed write landed in the same store that
    // verify/list read, and the token authenticates through that service.
    const listed = await stack.keys.list(TENANT);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(key.id);
    const view = await stack.keys.verify(token);
    expect(view.id).toBe(key.id);
    expect(view.serviceAccountId).toBe(ACCOUNT);

    expect(stack.audit.entries).toHaveLength(1);
    expect(stack.audit.entries[0]).toMatchObject({
      tenantId: TENANT,
      actorUserId: ACTOR.userId,
      action: 'gateway.tenant_api_key.create',
      resourceType: 'gateway_api_key',
      resourceId: key.id
    });
  });

  it('narrows a non-empty subset per dimension and rejects any superset with zero writes', async () => {
    seedGrant();
    const stack = makeStack();
    const { key } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'narrow',
      scopes: [' models.generate '],
      modelScope: ['gpt-x']
    });
    expect(key.scopes).toEqual({
      names: ['models.generate'],
      endpoints: ['/v1/chat'], // empty request dimension inherits the grant
      models: ['gpt-x'],
      ipAllowlist: ['10.0.0.0/8']
    });

    await expect(
      stack.governed.create(ACTOR, {
        serviceAccountId: ACCOUNT,
        name: 'x',
        scopes: ['models.read', 'admin']
      })
    ).rejects.toSatisfy(keyError('gateway_key_forbidden'));
    await expect(
      stack.governed.create(ACTOR, {
        serviceAccountId: ACCOUNT,
        name: 'x',
        modelScope: ['claude-y']
      })
    ).rejects.toSatisfy(keyError('gateway_key_forbidden'));

    expect(await stack.keys.list(TENANT)).toHaveLength(1); // only the narrowed key
    expect(stack.audit.entries).toHaveLength(1);
  });

  it('inherits grant restrictions instead of widening to unrestricted when requested scopes contain only blank strings', async () => {
    seedGrant({ workspaceScope: ['ws-prod'] });
    const stack = makeStack();
    const access = new GatewayAccess(stack.keys);
    const { key, token } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'blank-scope-arrays',
      scopes: ['   ', ''],
      endpointScope: [''],
      modelScope: ['\t'],
      workspaceScope: ['  '],
      ipAllowlist: [' ']
    });

    expect(key.scopes).toEqual({
      names: ['models.read', 'models.generate'],
      endpoints: ['/v1/chat'],
      models: ['gpt-x'],
      workspaces: ['ws-prod'],
      ipAllowlist: ['10.0.0.0/8']
    });

    await expect(
      access.checkAccess(`Bearer ${token}`, {
        endpoint: '/v1/admin',
        model: 'claude-opus',
        workspace: 'ws-other'
      })
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof GatewayAuthError && e.code === 'gateway_scope_denied'
    );

    const principal = await access.checkAccess(`Bearer ${token}`, {
      endpoint: '/v1/chat',
      model: 'gpt-x',
      workspace: 'ws-prod'
    });
    expect(principal.keyId).toBe(key.id);
  });

  it('denies actors without api.manage before any write', async () => {
    seedGrant();
    const stack = makeStack();
    await expect(
      stack.governed.create(
        { tenantId: TENANT, userId: 'mallory' },
        {
          serviceAccountId: ACCOUNT,
          name: 'x'
        }
      )
    ).rejects.toSatisfy(keyError('gateway_key_forbidden'));
    expect(await stack.keys.list(TENANT)).toHaveLength(0);
    expect(stack.audit.entries).toHaveLength(0);
  });

  it('treats missing or disabled accounts and blank requests as invalid/not-found', async () => {
    const stack = makeStack();
    await expect(
      stack.governed.create(ACTOR, { serviceAccountId: 'ghost0000000', name: 'x' })
    ).rejects.toSatisfy(keyError('gateway_key_not_found'));

    seedGrant({ status: 'disabled' });
    await expect(
      stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'x' })
    ).rejects.toSatisfy(keyError('gateway_key_not_found'));

    seedGrant();
    await expect(
      stack.governed.create(ACTOR, { serviceAccountId: '', name: 'x' })
    ).rejects.toSatisfy(keyError('gateway_key_invalid'));
    await expect(
      stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: '   ' })
    ).rejects.toSatisfy(keyError('gateway_key_invalid'));
    expect(await stack.keys.list(TENANT)).toHaveLength(0);
  });
});

describe('governed key revoke (memory)', () => {
  it('revokes an active bound key once, with audit, and the token stops authenticating', async () => {
    seedGrant();
    const stack = makeStack();
    const { key, token } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k'
    });

    const revoked = await stack.governed.revoke(ACTOR, key.id);
    expect(revoked.status).toBe('revoked');
    expect(revoked.revokedAt).toBe(now().toISOString());
    await expect(stack.keys.verify(token)).rejects.toSatisfy(keyError('gateway_key_revoked'));

    expect(stack.audit.entries.at(-1)).toMatchObject({
      action: 'gateway.tenant_api_key.revoke',
      resourceId: key.id,
      payload: { service_account_id: ACCOUNT }
    });

    // Already revoked: the SQL twin would match zero rows.
    await expect(stack.governed.revoke(ACTOR, key.id)).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );
  });

  it('governed and personal key paths stay mutually invisible', async () => {
    seedGrant();
    const stack = makeStack();
    const personal = await stack.keys.create({ tenantId: TENANT, userId: ACTOR.userId, name: 'p' });
    // Personal keys are not account-bound: the governed locator misses.
    await expect(stack.governed.revoke(ACTOR, personal.key.id)).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );

    const { key, token } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'g'
    });
    // Legacy parity: the personal SQL filters `service_account_id IS NULL`.
    await expect(stack.keys.revoke(TENANT, key.id)).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );
    await expect(stack.keys.rotate(TENANT, key.id)).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );
    // ...and the governed token still authenticates through the one authority.
    await expect(stack.keys.verify(token)).resolves.toMatchObject({ id: key.id });
  });
});

describe('governed key rotate (memory)', () => {
  it('keeps the old key usable until the overlap deadline, then the sweeper revokes it', async () => {
    seedGrant();
    const stack = makeStack();
    const first = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'narrow',
      scopes: ['models.read']
    });

    const rotated = await stack.governed.rotate(ACTOR, first.key.id, {
      overlapHours: 2,
      reason: 'monthly'
    });
    expect(rotated.token).toMatch(/^keeco-sk-[0-9a-f]{48}$/);
    expect(rotated.key.name).toBe('narrow');
    expect(rotated.key.userId).toBe(OWNER);
    expect(rotated.key.serviceAccountId).toBe(ACCOUNT);
    expect(rotated.key.scopes).toEqual({
      names: ['models.read'],
      endpoints: ['/v1/chat'],
      models: ['gpt-x'],
      ipAllowlist: ['10.0.0.0/8']
    });
    expect(rotated.key.scopes).toEqual(first.key.scopes);

    // Overlap window: both tokens authenticate; the old row carries the deadline.
    await expect(stack.keys.verify(first.token)).resolves.toMatchObject({ id: first.key.id });
    await expect(stack.keys.verify(rotated.token)).resolves.toMatchObject({
      id: rotated.key.id
    });
    const oldRow = (await stack.keys.list(TENANT)).find((row) => row.id === first.key.id);
    expect(oldRow?.rotationDueAt).toBe(new Date(clock.now.getTime() + 2 * 3_600_000).toISOString());

    const rotateAudit = stack.audit.entries.find(
      (entry) => entry.action === 'gateway.tenant_api_key.rotate'
    );
    expect(rotateAudit?.resourceId).toBe(first.key.id);
    expect(rotateAudit?.payload.replacement_id).toBe(rotated.key.id);

    // Past the deadline the old token is rejected distinctly, the new one lives.
    clock.now = new Date(clock.now.getTime() + 2 * 3_600_000 + 1);
    await expect(stack.keys.verify(first.token)).rejects.toSatisfy(
      keyError('gateway_key_rotation_due')
    );
    await expect(stack.keys.verify(rotated.token)).resolves.toMatchObject({
      id: rotated.key.id
    });

    expect(await stack.governedStore.revokeDueRotations(clock.now.toISOString())).toBe(1);
    await expect(stack.keys.verify(first.token)).rejects.toSatisfy(keyError('gateway_key_revoked'));
  });

  it('defaults the overlap to 24h, rejects beyond 720h, and accepts explicit bounds', async () => {
    seedGrant();
    const stack = makeStack();
    const day = 24 * 3_600_000;

    const a = await stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'a' });
    await stack.governed.rotate(ACTOR, a.key.id); // no hours → 24
    const aRow = (await stack.keys.list(TENANT)).find((row) => row.id === a.key.id);
    expect(aRow?.rotationDueAt).toBe(new Date(clock.now.getTime() + day).toISOString());

    const b = await stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'b' });
    await stack.governed.rotate(ACTOR, b.key.id, { overlapHours: 0 }); // <=0 → 24
    const bRow = (await stack.keys.list(TENANT)).find((row) => row.id === b.key.id);
    expect(bRow?.rotationDueAt).toBe(new Date(clock.now.getTime() + day).toISOString());

    const c = await stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'c' });
    await expect(stack.governed.rotate(ACTOR, c.key.id, { overlapHours: 721 })).rejects.toSatisfy(
      keyError('gateway_key_invalid')
    );
    const cRow = (await stack.keys.list(TENANT)).find((row) => row.id === c.key.id);
    expect(cRow?.rotationDueAt).toBeNull(); // rejected before any write
  });
});

describe('audit and transaction discipline (memory)', () => {
  it('rolls the key write back when the audit sink fails in the same transaction', async () => {
    seedGrant();
    const stack = makeStack();
    const failing: GatewayKeyAuditWriter = {
      async record(): Promise<void> {
        throw new Error('audit down');
      }
    };
    const governed = new GovernedGatewayKeyService({
      store: stack.governedStore,
      accounts,
      permissions,
      transactor: stack.transactor,
      audit: failing,
      now
    });

    await expect(governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'k' })).rejects.toThrow(
      'audit down'
    );
    expect(await stack.keys.list(TENANT)).toHaveLength(0); // snapshot restored
    expect(stack.audit.entries).toHaveLength(0);
  });

  it('rejects null, undefined and foreign handles at every governed write port', async () => {
    const stack = makeStack();
    const bad: unknown[] = [null, undefined, {}, { gatewayKeyTx: 'forged' }];
    const foreign: DirectoryTx = {
      directoryTx: 'identity-directory-tx',
      storage: {} as DirectoryTx['storage']
    }; // identity subsystem handle
    const iso = now().toISOString();

    for (const handle of [...bad, foreign]) {
      const tx = handle as GatewayKeyTx;
      await expect(stack.governedStore.insertKey(record({}), tx)).rejects.toThrow(
        'InMemoryGovernedKeyStore 需要事务句柄。'
      );
      await expect(
        stack.governedStore.revokeTenantKey(TENANT, ACCOUNT, 'gk_x', iso, tx)
      ).rejects.toThrow('InMemoryGovernedKeyStore 需要事务句柄。');
      await expect(
        stack.governedStore.markRotationDue(TENANT, ACCOUNT, 'gk_x', iso, 'gk_repl', tx)
      ).rejects.toThrow('InMemoryGovernedKeyStore 需要事务句柄。');
      await expect(
        new InMemoryGatewayKeyAuditLog().record(
          {
            tenantId: TENANT,
            actorUserId: ACTOR.userId,
            action: 'gateway.tenant_api_key.create',
            resourceType: 'gateway_api_key',
            resourceId: 'gk_x',
            payload: {},
            at: iso
          },
          tx
        )
      ).rejects.toThrow('InMemoryGatewayKeyAuditLog 需要事务句柄。');
    }
    // The store's own handle is accepted — rejection is about type, not mood.
    await expect(
      stack.governedStore.insertKey(record({ id: 'gk_ok' }), new InMemoryGatewayKeyTx())
    ).resolves.toBeUndefined();
    expect(await stack.keysStore.findById(TENANT, 'gk_ok')).toMatchObject({ id: 'gk_ok' });
  });
});

describe('hash schemes (memory)', () => {
  it('rejects incorrect key formats even when the stored hash matches', async () => {
    const { keys, keysStore } = makeStack();
    for (const token of [
      `lkdg_${'a'.repeat(32)}`,
      `sk-tl-${'a'.repeat(48)}`,
      'a'.repeat(57),
      `keeco-sk-${'a'.repeat(47)}`,
      `keeco-sk-${'a'.repeat(49)}`,
      `keeco-sk-${'A'.repeat(48)}`
    ]) {
      await keysStore.insert(record({ tokenHash: hashGatewayToken(token) }));
      await expect(keys.verify(token)).rejects.toSatisfy(keyError('gateway_key_invalid'));
    }
  });

  it('authenticates a legacy v1 row and CAS-upgrades it to the current scheme in place', async () => {
    const stack = makeStack();
    const token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    await stack.keysStore.insert(
      record({
        id: 'gk_legacy1',
        tokenHash: legacySha256Hex(token),
        hashScheme: 'legacy-sha256-hex'
      })
    );

    const view = await stack.keys.verify(token);
    expect(view.id).toBe('gk_legacy1');

    const row = await stack.keysStore.findById(TENANT, 'gk_legacy1');
    expect(row?.hashScheme).toBe(CURRENT_HASH_SCHEME);
    expect(row?.tokenHash).toBe(hashGatewayToken(token));
    // And the same token verifies again through the upgraded digest.
    await expect(stack.keys.verify(token)).resolves.toMatchObject({ id: 'gk_legacy1' });
  });

  it('authenticates a legacy v2 row only when the deployment pepper is configured', async () => {
    const stack = makeStack();
    const pepper = randomBytes(32);
    const token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    await stack.keysStore.insert(
      record({
        id: 'gk_legacy2',
        tokenHash: legacyHmacB64(token, pepper),
        hashScheme: 'legacy-hmac-sha256-b64'
      })
    );

    // Without the pepper no v2 digest is computed — the row is unreachable.
    const plain = new GatewayKeyService(stack.keysStore);
    await expect(plain.verify(token)).rejects.toSatisfy(keyError('gateway_key_invalid'));

    const peppered = new GatewayKeyService(stack.keysStore, { legacyPepper: pepper });
    await expect(peppered.verify(token)).resolves.toMatchObject({ id: 'gk_legacy2' });
    const row = await stack.keysStore.findById(TENANT, 'gk_legacy2');
    expect(row?.hashScheme).toBe(CURRENT_HASH_SCHEME);
  });

  it('rejects a row whose stored hash does not match its declared scheme', async () => {
    const stack = makeStack();
    const token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    // A v1 digest filed under the current scheme: the lookup hits it, the
    // constant-time compare for the declared scheme must not.
    await stack.keysStore.insert(
      record({ id: 'gk_lie', tokenHash: legacySha256Hex(token), hashScheme: CURRENT_HASH_SCHEME })
    );
    await expect(stack.keys.verify(token)).rejects.toSatisfy(keyError('gateway_key_invalid'));
  });
});

describe('bound-key account liveness (memory)', () => {
  it('a bound key stops authenticating the moment its account is disabled', async () => {
    seedGrant();
    const stack = makeStack();
    const { token } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k'
    });
    await expect(stack.keys.verify(token)).resolves.toMatchObject({ serviceAccountId: ACCOUNT });

    accountStatus.set(`${TENANT}/${ACCOUNT}`, 'disabled');
    await expect(stack.keys.verify(token)).rejects.toSatisfy(keyError('gateway_key_revoked'));
  });
});

describe('rotation link §5 (memory)', () => {
  it('rotate records the successor link on the held row, in the same transaction', async () => {
    seedGrant();
    const stack = makeStack();
    const held = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'narrow',
      scopes: ['models.read']
    });
    expect(held.key.replacementKeyId ?? null).toBeNull();

    const rotated = await stack.governed.rotate(ACTOR, held.key.id, { overlapHours: 2 });
    const heldRow = await stack.keysStore.findById(TENANT, held.key.id);
    expect(heldRow?.replacementKeyId).toBe(rotated.key.id);
    // The successor is born unlinked.
    const successorRow = await stack.keysStore.findById(TENANT, rotated.key.id);
    expect(successorRow?.replacementKeyId ?? null).toBeNull();
    // The rotate audit names the successor (round 1) and the row confirms it.
    const rotateAudit = stack.audit.entries.find(
      (entry) => entry.action === 'gateway.tenant_api_key.rotate'
    );
    expect(rotateAudit?.payload.replacement_id).toBe(rotated.key.id);
  });

  it('verifies the recorded successor — explicitly or by the stored link — past the deadline', async () => {
    seedGrant();
    const stack = makeStack();
    const held = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'narrow',
      scopes: ['models.read']
    });
    const rotated = await stack.governed.rotate(ACTOR, held.key.id, { overlapHours: 2 });

    // Stored-successor default: no nomination needed.
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id
      })
    ).resolves.toMatchObject({ ok: true, replacement: { id: rotated.key.id } });
    // Explicit nomination of exactly the recorded successor.
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id,
        proposedCredentialId: rotated.key.id
      })
    ).resolves.toMatchObject({ ok: true });

    // The hand-over is precisely FOR the post-deadline moment: the held
    // token no longer authenticates, the link still resolves.
    clock.now = new Date(clock.now.getTime() + 2 * 3_600_000 + 1);
    await expect(stack.keys.verify(held.token)).rejects.toSatisfy(
      keyError('gateway_key_rotation_due')
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id
      })
    ).resolves.toMatchObject({ ok: true, replacement: { id: rotated.key.id } });
  });

  it('rejects a widening successor per dimension — dropping to unrestricted is expansion too', async () => {
    seedGrant();
    const stack = makeStack();
    const held = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'narrow',
      scopes: ['models.read']
    });
    // A successor that inherits the FULL grant is wider on names.
    const wide = await stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'wide' });
    // Wire the link exactly like the governed rotate does (store-level port).
    await stack.transactor.within((tx) =>
      stack.governedStore.markRotationDue(
        TENANT,
        ACCOUNT,
        held.key.id,
        new Date(clock.now.getTime() + 3_600_000).toISOString(),
        wide.key.id,
        tx
      )
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: wide.key.id
    });

    // Narrow-to-unrestricted: a held dimension going empty would WIDEN.
    // Governed create inherits the grant on empty dimensions, so craft a
    // successor with an actually-empty ip dimension at the store level.
    const held2 = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'n2',
      scopes: ['models.read']
    });
    await stack.keysStore.insert(
      record({
        id: 'gk_empty_ip',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'] } // ipAllowlist dimension absent = empty
      })
    );
    await stack.transactor.within((tx) =>
      stack.governedStore.markRotationDue(
        TENANT,
        ACCOUNT,
        held2.key.id,
        new Date(clock.now.getTime() + 3_600_000).toISOString(),
        'gk_empty_ip',
        tx
      )
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held2.key.id
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: 'gk_empty_ip'
    });
  });

  it('rejects rotation links that widen a closed ([]) scope dimension to non-empty or unrestricted, while allowing closed-to-closed', async () => {
    seedGrant();
    const stack = makeStack();
    const deadline = new Date(clock.now.getTime() + 3_600_000).toISOString();

    // Closed endpoints ([]) -> non-empty endpoints (['chat']): must reject as scope_expansion.
    await stack.keysStore.insert(
      record({
        id: 'gk_closed_ep_1',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'], endpoints: [] }
      })
    );
    await stack.keysStore.insert(
      record({
        id: 'gk_open_ep_chat',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'], endpoints: ['chat'] }
      })
    );
    await stack.transactor.within((tx) =>
      stack.governedStore.markRotationDue(
        TENANT,
        ACCOUNT,
        'gk_closed_ep_1',
        deadline,
        'gk_open_ep_chat',
        tx
      )
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: 'gk_closed_ep_1'
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: 'gk_open_ep_chat'
    });

    // Closed endpoints ([]) -> absent/unrestricted endpoints: must reject as scope_expansion.
    await stack.keysStore.insert(
      record({
        id: 'gk_closed_ep_2',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'], endpoints: [] }
      })
    );
    await stack.keysStore.insert(
      record({
        id: 'gk_unrestricted_ep',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'] }
      })
    );
    await stack.transactor.within((tx) =>
      stack.governedStore.markRotationDue(
        TENANT,
        ACCOUNT,
        'gk_closed_ep_2',
        deadline,
        'gk_unrestricted_ep',
        tx
      )
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: 'gk_closed_ep_2'
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'scope_expansion',
      proposedCredentialId: 'gk_unrestricted_ep'
    });

    // Closed endpoints ([]) -> closed endpoints ([]): non-expanding, allowed.
    await stack.keysStore.insert(
      record({
        id: 'gk_closed_ep_3',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'], endpoints: [] }
      })
    );
    await stack.keysStore.insert(
      record({
        id: 'gk_closed_ep_successor',
        serviceAccountId: ACCOUNT,
        scopes: { names: ['models.read'], endpoints: [] }
      })
    );
    await stack.transactor.within((tx) =>
      stack.governedStore.markRotationDue(
        TENANT,
        ACCOUNT,
        'gk_closed_ep_3',
        deadline,
        'gk_closed_ep_successor',
        tx
      )
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: 'gk_closed_ep_3'
      })
    ).resolves.toMatchObject({
      ok: true,
      replacement: { id: 'gk_closed_ep_successor' }
    });
  });

  it('rotate rejects non-finite overlapHours and unparseable held expiresAt', async () => {
    seedGrant();
    const stack = makeStack();
    const active = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'active-key',
      scopes: ['models.read']
    });

    for (const overlapHours of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await expect(
        stack.governed.rotate(ACTOR, active.key.id, { overlapHours })
      ).rejects.toMatchObject({
        name: 'GatewayKeyError',
        code: 'gateway_key_invalid'
      });
    }

    for (const [id, expiresAt] of [
      ['gk_corrupt_expiry', 'not-a-timestamp'],
      ['gk_empty_expiry', '']
    ] as const) {
      await stack.keysStore.insert(
        record({
          id,
          serviceAccountId: ACCOUNT,
          scopes: { names: ['models.read'] },
          expiresAt
        })
      );
      await expect(stack.governed.rotate(ACTOR, id, { overlapHours: 1 })).rejects.toMatchObject({
        name: 'GatewayKeyError',
        code: 'gateway_key_not_found'
      });
    }
  });

  it('rejects nominations that are not the stored successor, and unknown or foreign rows', async () => {
    seedGrant();
    grants.set('t1/svc987654321', {
      ownerUserId: OWNER,
      scopes: ['models.read'],
      endpointScope: [],
      modelScope: [],
      workspaceScope: [],
      ipAllowlist: []
    });
    accountStatus.set('t1/svc987654321', 'active');
    const stack = makeStack();
    const held = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k',
      scopes: ['models.read']
    });
    const rotated = await stack.governed.rotate(ACTOR, held.key.id, { overlapHours: 1 });

    // A same-subject key that is NOT the stored successor: nomination fails
    // the exact-link check.
    const fresh = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'fresh',
      scopes: ['models.read']
    });
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id,
        proposedCredentialId: fresh.key.id
      })
    ).resolves.toMatchObject({ ok: false, reason: 'no_link', proposedCredentialId: fresh.key.id });

    // A fresh key has no link at all: no_link with a null successor.
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: fresh.key.id
      })
    ).resolves.toMatchObject({ ok: false, reason: 'no_link', proposedCredentialId: null });

    // Someone else's key nominated explicitly: found, but foreign.
    const foreign = await stack.governed.create(ACTOR, {
      serviceAccountId: 'svc987654321',
      name: 'f',
      scopes: ['models.read']
    });
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id,
        proposedCredentialId: foreign.key.id
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'subject_mismatch',
      proposedCredentialId: foreign.key.id
    });

    // Unknown held row / unknown nomination.
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: 'gk_missing'
      })
    ).resolves.toMatchObject({ ok: false, reason: 'held_not_found' });
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id,
        proposedCredentialId: 'gk_missing'
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'proposed_not_found',
      proposedCredentialId: 'gk_missing'
    });

    // Held row bound to a different subject.
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: 'svc987654321',
        heldCredentialId: held.key.id
      })
    ).resolves.toMatchObject({ ok: false, reason: 'held_not_found' });

    // A linked successor that itself became unusable.
    await stack.governed.revoke(ACTOR, rotated.key.id);
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: held.key.id
      })
    ).resolves.toMatchObject({
      ok: false,
      reason: 'proposed_unusable',
      code: 'gateway_key_revoked',
      proposedCredentialId: rotated.key.id
    });
  });

  it('recordRotationLinkRejection writes a recoverable SERVICE-actor audit row and mutates nothing', async () => {
    seedGrant();
    const stack = makeStack();
    const held = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k',
      scopes: ['models.read']
    });
    const before = await stack.keys.list(TENANT);

    await stack.governed.recordRotationLinkRejection({
      tenantId: TENANT,
      subjectId: ACCOUNT,
      heldCredentialId: held.key.id,
      proposedCredentialId: null,
      reason: 'no_link'
    });

    expect((await stack.keys.list(TENANT)).map((row) => row.status)).toEqual(
      before.map((row) => row.status)
    );
    // The create audit plus exactly one rejection row — nothing else moved.
    expect(stack.audit.entries).toHaveLength(2);
    expect(stack.audit.entries.at(-1)).toMatchObject({
      tenantId: TENANT,
      actorUserId: null,
      actorKind: 'service',
      actorSubjectId: ACCOUNT,
      action: 'gateway.tenant_api_key.rotation_link_rejected',
      resourceType: 'gateway_api_key',
      resourceId: held.key.id,
      payload: {
        subject_kind: 'service',
        subject_id: ACCOUNT,
        held_credential_id: held.key.id,
        proposed_credential_id: null,
        reason: 'no_link',
        recoverable: true
      }
    });
  });
});

describe('key service admission and inspect (memory)', () => {
  it('inspect maps the four credential states to distinct codes without a token', async () => {
    seedGrant();
    const stack = makeStack();
    const { key } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k'
    });

    await expect(stack.keys.inspect(TENANT, key.id)).resolves.toMatchObject({ id: key.id });

    // Expiry.
    clock.now = new Date(clock.now.getTime() + 1);
    const expiring = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'e',
      expiresAt: new Date(clock.now.getTime() + 1_000).toISOString()
    });
    clock.now = new Date(clock.now.getTime() + 2_000);
    await expect(stack.keys.inspect(TENANT, expiring.key.id)).rejects.toSatisfy(
      keyError('gateway_key_expired')
    );

    // Rotation deadline and revocation on the first key.
    await stack.governed.rotate(ACTOR, key.id, { overlapHours: 1 });
    await expect(stack.keys.inspect(TENANT, key.id)).resolves.toMatchObject({ id: key.id });
    clock.now = new Date(clock.now.getTime() + 3_600_000 + 1);
    await expect(stack.keys.inspect(TENANT, key.id)).rejects.toSatisfy(
      keyError('gateway_key_rotation_due')
    );
    await stack.governedStore.revokeDueRotations(clock.now.toISOString());
    await expect(stack.keys.inspect(TENANT, key.id)).rejects.toSatisfy(
      keyError('gateway_key_revoked')
    );

    await expect(stack.keys.inspect(TENANT, 'gk_unknown')).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );
    // Cross-tenant read misses.
    await expect(stack.keys.inspect('t2', key.id)).rejects.toSatisfy(
      keyError('gateway_key_not_found')
    );
  });

  it('a closed service stops admitting and drain waits for the admitted call', async () => {
    seedGrant();
    const stack = makeStack();
    const { key } = await stack.governed.create(ACTOR, {
      serviceAccountId: ACCOUNT,
      name: 'k'
    });

    // Admit an inspect whose store read hangs until released.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const base = stack.keysStore.findById.bind(stack.keysStore);
    (stack.keysStore as unknown as { findById: unknown }).findById = async (
      tenantId: string,
      id: string
    ) => {
      await gate;
      return base(tenantId, id);
    };
    const inFlight = stack.keys.inspect(TENANT, key.id);
    let settled = false;
    void inFlight.then(() => {
      settled = true;
    });

    stack.keys.close(); // stop admitting while the call is in flight
    const drained = stack.keys.drain();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false); // still waiting on the store

    await expect(stack.keys.inspect(TENANT, key.id)).rejects.toSatisfy(
      keyError('gateway_key_unavailable')
    );
    await expect(
      stack.keys.verifyRotationLink({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: key.id
      })
    ).rejects.toSatisfy(keyError('gateway_key_unavailable'));

    release();
    await expect(inFlight).resolves.toMatchObject({ id: key.id }); // admitted work settles
    await expect(drained).resolves.toBeUndefined(); // and THEN drain resolves
    expect(stack.keys.closed).toBe(true);
  });

  it('a closed governed service rejects writes with gateway_key_unavailable', async () => {
    seedGrant();
    const stack = makeStack();
    stack.governed.close();
    await expect(
      stack.governed.create(ACTOR, { serviceAccountId: ACCOUNT, name: 'k' })
    ).rejects.toSatisfy(keyError('gateway_key_unavailable'));
    await expect(
      stack.governed.recordRotationLinkRejection({
        tenantId: TENANT,
        subjectId: ACCOUNT,
        heldCredentialId: 'gk_x',
        proposedCredentialId: null,
        reason: 'no_link'
      })
    ).rejects.toSatisfy(keyError('gateway_key_unavailable'));
  });
});
