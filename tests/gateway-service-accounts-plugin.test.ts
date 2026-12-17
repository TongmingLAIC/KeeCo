import { Context } from '@keeco/cordis';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  CURRENT_HASH_SCHEME,
  GatewayKeyService,
  InMemoryGatewayApiKeyStore,
  InMemoryGatewayKeyAuditLog,
  InMemoryGatewayKeyTransactor,
  InMemoryGovernedKeyStore,
  createGatewayKeyPlugin,
  hashGatewayToken,
  type GatewayApiKeyRecord,
  type GatewayApiKeyStore,
  type GatewayServiceAccountGrant
} from '@keeco/model-gateway';

/**
 * P01c round 2: the gateway-key Cordis plugin's LIFECYCLE contract,
 * behaviorally — disposal waits for admitted verifications AND governed
 * write transactions to settle, a closed host rejects new work as
 * `gateway_key_unavailable`, the borrowed key store is never closed by the
 * plugin (the pool owner closes it after disposal settles), and an
 * initialization failure registers nothing and leaves the borrowed store
 * untouched.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 't1';
const ACCOUNT = 'svc123456789';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The composition root's borrowed key store, with lifecycle spies. */
class BorrowedKeyStore extends InMemoryGatewayApiKeyStore {
  endCalls = 0;
  closeCalls = 0;
  readGate = deferred();
  writeGate = deferred();

  end(): void {
    this.endCalls += 1;
  }

  close(): void {
    this.closeCalls += 1;
  }

  override async findByHashes(
    ...args: Parameters<GatewayApiKeyStore['findByHashes']>
  ): ReturnType<GatewayApiKeyStore['findByHashes']> {
    await this.readGate.promise;
    return super.findByHashes(...args);
  }

  override async insert(
    ...args: Parameters<GatewayApiKeyStore['insert']>
  ): ReturnType<GatewayApiKeyStore['insert']> {
    await this.writeGate.promise;
    return super.insert(...args);
  }
}

function makePluginDeps(keyStore: InMemoryGatewayApiKeyStore) {
  const grants = new Map<string, GatewayServiceAccountGrant>();
  grants.set(`${TENANT}/${ACCOUNT}`, {
    ownerUserId: 'owner-1',
    scopes: ['models.read'],
    endpointScope: [],
    modelScope: [],
    workspaceScope: [],
    ipAllowlist: []
  });
  const audit = new InMemoryGatewayKeyAuditLog();
  const transactor = new InMemoryGatewayKeyTransactor(keyStore, audit);
  return createGatewayKeyPlugin({
    keyStore,
    governed: {
      store: new InMemoryGovernedKeyStore(keyStore),
      accounts: {
        async read({ tenantId, subjectId }) {
          return grants.get(`${tenantId}/${subjectId}`) ?? null;
        }
      },
      permissions: {
        async authorize() {
          return 'allow';
        }
      },
      transactor,
      audit,
      now: () => FIXED_NOW
    }
  });
}

function keyRecord(id: string, token: string): GatewayApiKeyRecord {
  return {
    id,
    tenantId: TENANT,
    userId: 'owner-1',
    name: 'seeded',
    tokenPreview: `${token.slice(0, 13)}…${token.slice(-4)}`,
    tokenHash: hashGatewayToken(token),
    scopes: {},
    status: 'active',
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: FIXED_NOW.toISOString(),
    updatedAt: FIXED_NOW.toISOString(),
    serviceAccountId: ACCOUNT,
    rotationDueAt: null,
    hashScheme: CURRENT_HASH_SCHEME
  };
}

describe('gateway key Cordis plugin (round 2)', () => {
  it('disposal waits for an admitted verification and the borrowed store survives', async () => {
    const keyStore = new BorrowedKeyStore();
    keyStore.writeGate.resolve(); // seeding writes run open; only reads gate here
    const token = `keeco-sk-${randomBytes(24).toString('hex')}`;
    await keyStore.insert(keyRecord('gk_seed', token));
    const app = new Context();
    const fiber = app.plugin(makePluginDeps(keyStore));
    await fiber;
    const host = app.gatewayKeys;
    const governedHost = app.gatewayGovernedKeys;
    expect(host.closed).toBe(false);

    // Admit a verification whose store leg is gated.
    const verify = host.keys.verify(token);
    let verifySettled = false;
    void verify.then(() => {
      verifySettled = true;
    });
    let disposed = false;
    const disposing = fiber.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disposed).toBe(false); // disposal waits on the admitted verify
    expect(host.closed).toBe(true); // admission stopped immediately
    expect(governedHost.closed).toBe(true); // both hosts, one dispose

    keyStore.readGate.resolve();
    await expect(verify).resolves.toMatchObject({ id: 'gk_seed' });
    await expect(disposing).resolves.toBeUndefined();
    expect(verifySettled).toBe(true);
    expect(disposed).toBe(true);

    // New work after close is unavailable — reads and writes alike.
    await expect(host.keys.verify(token)).rejects.toMatchObject({
      code: 'gateway_key_unavailable'
    });
    await expect(host.keys.inspect(TENANT, 'gk_seed')).rejects.toMatchObject({
      code: 'gateway_key_unavailable'
    });
    await expect(
      governedHost.governed.create(
        { tenantId: TENANT, userId: 'admin-1' },
        { serviceAccountId: ACCOUNT, name: 'k' }
      )
    ).rejects.toMatchObject({ code: 'gateway_key_unavailable' });

    // The borrowed store was never closed, and still answers its owner.
    expect(keyStore.endCalls).toBe(0);
    expect(keyStore.closeCalls).toBe(0);
    await expect(keyStore.findById(TENANT, 'gk_seed')).resolves.toMatchObject({
      id: 'gk_seed'
    });
  });

  it('disposal converges over an admitted governed WRITE transaction', async () => {
    const keyStore = new BorrowedKeyStore(); // the write gate stays CLOSED
    const app = new Context();
    const fiber = app.plugin(makePluginDeps(keyStore));
    await fiber;

    const write = app.gatewayGovernedKeys.governed.create(
      { tenantId: TENANT, userId: 'admin-1' },
      { serviceAccountId: ACCOUNT, name: 'k' }
    );
    let disposed = false;
    const disposing = fiber.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disposed).toBe(false); // the governed transaction is in flight

    keyStore.writeGate.resolve();
    const created = await write;
    expect(created.key.serviceAccountId).toBe(ACCOUNT);
    await expect(disposing).resolves.toBeUndefined();
    expect(disposed).toBe(true);
    // The write committed; the audit landed with it.
    await expect(keyStore.findById(TENANT, created.key.id)).resolves.toMatchObject({
      status: 'active'
    });
  });

  it('an initialization failure registers nothing and never touches the borrowed store', async () => {
    const keyStore = new BorrowedKeyStore();
    const audit = new InMemoryGatewayKeyAuditLog();
    const deps = {
      keyStore,
      get keyOptions(): { now: () => Date } {
        throw new Error('bad wiring');
      },
      governed: {
        store: new InMemoryGovernedKeyStore(keyStore),
        accounts: {
          async read() {
            return null;
          }
        },
        permissions: {
          async authorize() {
            return 'allow' as const;
          }
        },
        transactor: new InMemoryGatewayKeyTransactor(keyStore, audit),
        audit,
        now: () => FIXED_NOW
      }
    };

    const app = new Context();
    const fiber = app.plugin(createGatewayKeyPlugin(deps));
    const applied = await fiber.then(
      () => 'applied',
      (error: unknown) => error
    );
    expect(applied).toBeInstanceOf(Error);
    expect((applied as Error).message).toBe('bad wiring');
    expect(app.gatewayKeys).toBeUndefined();
    expect(app.gatewayGovernedKeys).toBeUndefined();

    // The borrowed store survived the failed initialization untouched.
    expect(keyStore.endCalls).toBe(0);
    expect(keyStore.closeCalls).toBe(0);
    await expect(keyStore.list(TENANT)).resolves.toEqual([]);
    // And the store still serves a fresh, unrelated service — the resource
    // remains owned by whoever lent it in.
    const fresh = new GatewayKeyService(keyStore);
    await expect(fresh.list(TENANT)).resolves.toEqual([]);
  });
});
