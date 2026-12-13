import { Context } from '@keeco/cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { StorageEngine } from '@keeco/storage/driver';
import {
  IdentityAuthorizationService,
  SqlServiceAccountStore,
  createServiceAccountPlugin,
  type ServiceAccountStore
} from '@keeco/identity';
import { openIdentityDirectory, type IdentityDirectory } from './helpers/identity-directory.js';

/**
 * The identity service-account Cordis plugin's lifecycle contract — disposal waits for admitted work to settle
 * (in-flight reads and writes converge before dispose resolves), a closed
 * host rejects new work as unavailable, the borrowed stores are never
 * closed or destroyed by the plugin (their owner closes them after
 * disposal settles), and an initialization failure leaves every borrowed
 * resource untouched.
 */

const FIXED_NOW = new Date('2026-09-19T00:00:00Z');
const TENANT = 'tenant-a';
const MANAGER = { userId: 'manager', tenantId: TENANT };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/**
 * The composition root's borrowed store with lifecycle spies: the plugin
 * must never call `end`/`close` — those belong to the pool owner — and the
 * store must stay usable after the plugin is gone.
 */
class BorrowedStore extends SqlServiceAccountStore {
  endCalls = 0;
  closeCalls = 0;
  readGate = deferred();

  end(): void {
    this.endCalls += 1;
  }

  close(): void {
    this.closeCalls += 1;
  }

  override async readPrincipal(query: Parameters<ServiceAccountStore['readPrincipal']>[0]) {
    await this.readGate.promise;
    return super.readPrincipal(query);
  }
}

const opened: IdentityDirectory[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((directory) => directory.close()));
});

async function openDirectory() {
  const h = await openIdentityDirectory({ now: () => FIXED_NOW });
  opened.push(h);
  return h;
}

async function makeDeps(
  storeOf: (engine: StorageEngine) => SqlServiceAccountStore = (engine) =>
    new SqlServiceAccountStore(engine)
) {
  const h = await openDirectory();
  const store = storeOf(h.engine);
  const authorization = new IdentityAuthorizationService({
    users: h.users,
    directory: h.directory,
    transactor: h.transactor,
    audit: h.audit,
    now: () => FIXED_NOW
  });
  await h.seedUser({ id: 'manager', tenantId: TENANT, roles: ['api_admin'] });
  return {
    plugin: createServiceAccountPlugin({
      store,
      authorization,
      transactor: h.transactor,
      audit: h.audit
    })
  };
}

describe('identity service-account Cordis plugin (round 2)', () => {
  it('disposal waits for an admitted read; new work is rejected once closed', async () => {
    let store: BorrowedStore;
    const { plugin } = await makeDeps((engine) => (store = new BorrowedStore(engine)));
    const app = new Context();
    const fiber = app.plugin(plugin);
    await fiber;
    const host = app.serviceAccounts;

    // Seed one account through the host while it is open.
    const created = await host.accounts.create(MANAGER, { tenantId: TENANT, name: 'CI Bot' });
    expect(created.name).toBe('CI Bot');

    // Admit a read whose store leg is gated; dispose must NOT settle first.
    const read = host.accounts.authority.read({ tenantId: TENANT, subjectId: created.id });
    let readSettled = false;
    void read.then(() => {
      readSettled = true;
    });
    let disposed = false;
    const disposing = fiber.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disposed).toBe(false); // disposal is waiting on the admitted read
    expect(host.accounts.closed).toBe(true); // admission stopped immediately

    store!.readGate.resolve();
    await expect(read).resolves.toMatchObject({ id: created.id }); // the read converges
    await expect(disposing).resolves.toBeUndefined(); // and THEN dispose settles
    expect(readSettled).toBe(true);
    expect(disposed).toBe(true);

    // New work after close: unavailable, and nothing was written.
    const rejected = await host.accounts
      .create(MANAGER, { tenantId: TENANT, name: 'Another' })
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(rejected).toMatchObject({ kind: 'unavailable', code: 'service_closed' });

    // The borrowed store was never closed or ended, and still answers.
    expect(store!.endCalls).toBe(0);
    expect(store!.closeCalls).toBe(0);
    await expect(store!.list(TENANT)).resolves.toHaveLength(1);
  });

  it('disposal converges over an admitted WRITE transaction too', async () => {
    class SlowTxStore extends SqlServiceAccountStore {
      txGate = deferred();
      override async create(
        ...args: Parameters<SqlServiceAccountStore['create']>
      ): ReturnType<SqlServiceAccountStore['create']> {
        await this.txGate.promise;
        return super.create(...args);
      }
    }
    let store: SlowTxStore;
    const { plugin } = await makeDeps((engine) => (store = new SlowTxStore(engine)));
    const app = new Context();
    const fiber = app.plugin(plugin);
    await fiber;
    const host = app.serviceAccounts;

    const write = host.accounts.create(MANAGER, { tenantId: TENANT, name: 'CI Bot' });
    let disposed = false;
    const disposing = fiber.dispose().then(() => {
      disposed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(disposed).toBe(false); // the write transaction is still in flight

    store!.txGate.resolve();
    await expect(write).resolves.toMatchObject({ name: 'CI Bot' });
    await expect(disposing).resolves.toBeUndefined();
    expect(disposed).toBe(true);
    await expect(store!.list(TENANT)).resolves.toHaveLength(1); // committed
  });

  it('an initialization failure registers nothing and never touches the borrowed store', async () => {
    const h = await openDirectory();
    const store = new BorrowedStore(h.engine);
    const { users, directory, transactor, audit } = h;
    // A dependency that fails on first use: the host constructor reads
    // `deps.authorization` and the service reaches `deps.now` lazily — a
    // throwing getter forces the initialization failure inside apply().
    const explodingDeps = {
      store,
      authorization: new IdentityAuthorizationService({
        users,
        directory,
        transactor,
        audit,
        now: () => FIXED_NOW
      }),
      transactor,
      audit,
      get now(): () => Date {
        throw new Error('bad wiring');
      }
    } as unknown as Parameters<typeof createServiceAccountPlugin>[0];

    const app = new Context();
    const fiber = app.plugin(createServiceAccountPlugin(explodingDeps));
    const applied = await fiber.then(
      () => 'applied',
      (error: unknown) => error
    );
    expect(applied).toBeInstanceOf(Error);
    expect((applied as Error).message).toBe('bad wiring');
    expect(app.serviceAccounts).toBeUndefined();

    // The borrowed store survived the failed initialization untouched.
    expect(store.endCalls).toBe(0);
    expect(store.closeCalls).toBe(0);
    await expect(store.list(TENANT)).resolves.toEqual([]);
  });
});
