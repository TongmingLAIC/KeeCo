import Fastify from 'fastify';
import { openComposition, personalLocalProfile } from '@keeco/plugins';
import { readHostBundle } from '@keeco/plugins/composition';
import { releasePluginDeclaration } from '@keeco/contracts';
import { createStarmapPlugin } from '@keeco/plugins/starmap';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { InMemoryCredentialStore, createCredentialsPlugin } from '@keeco/credentials';
import {
  ConnectionsService,
  createConnectionsPlugin,
  createConnectorPlugin,
  createInMemoryTestConnector,
  type ManagedConnectorProvider,
  type PersonalConnectorDefinition
} from '@keeco/connections';
import { describe, expect, it, vi } from 'vitest';
import { registerConnectorRoutes } from '../apps/api/src/connectors.js';

const tenant = newEntityId();
const user = newEntityId();
const other = newEntityId();
const resolveAccountId = async (_tenant: string, accountId: string) => accountId;
const connect = (service: ConnectionsService, extra: Record<string, unknown> = {}) =>
  service.connect({
    tenantId: tenant,
    userId: user,
    connectorId: 'test-service',
    visibility: 'personal',
    account: extra
  });
const selection = (connectionId: string, operations = ['echo']) => ({
  connectorId: 'test-service',
  connectionId,
  operations
});
const fixture = () => {
  const store = new InMemoryCredentialStore();
  const handle = createInMemoryTestConnector();
  const service = new ConnectionsService({
    resolveAccountId,
    store,
    adapters: [handle.adapter]
  });
  return { store, handle, service };
};

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('unified connections Cordis plugin', () => {
  it('records trusted authorization methods without accepting claims from account input', async () => {
    const { service } = fixture();
    const legacy = await connect(service, { authorizationMethod: 'oauth' });
    expect(legacy.authorizationMethod).toBeUndefined();
    const verified = await service.connect({
      tenantId: tenant,
      userId: user,
      connectorId: 'test-service',
      visibility: 'personal',
      authorizationMethod: 'oauth',
      account: {}
    });
    expect(verified.authorizationMethod).toBe('oauth');
    const listed = await service.list(tenant, user);
    expect(
      listed.find((item) => item.connectionId === verified.connectionId)?.authorizationMethod
    ).toBe('oauth');
    expect(JSON.stringify(listed)).not.toContain('test-token');
    service.close();
  });
  it('registers from a provider fiber, retracts on unload, and preserves accounts for reload', async () => {
    const ctx = new Context();
    const handle = createInMemoryTestConnector();
    try {
      await ctx.plugin(createCredentialsPlugin(new InMemoryCredentialStore()));
      await ctx.plugin(createConnectionsPlugin({ resolveAccountId }));
      const provider = ctx.plugin(createConnectorPlugin(handle.adapter));
      await provider;
      const account = await connect(ctx.connections.service);
      expect(ctx.connections.catalog()).toHaveLength(1);
      expect(ctx.connections.registry.connectorOf(handle.adapter.id)).toBe(
        ctx.connections.service.personalConnectorOf(handle.adapter.id)
      );
      expect(
        await ctx.connections.invoke(tenant, user, selection(account.connectionId), 'echo', {
          message: 'hello'
        })
      ).toMatchObject({ echo: { message: 'hello' } });
      await provider.dispose();
      expect(ctx.connections.catalog()).toEqual([]);
      expect(ctx.connections.registry.connectorOf(handle.adapter.id)).toBeNull();
      await expect(
        ctx.connections.invoke(tenant, user, selection(account.connectionId), 'echo', {})
      ).rejects.toMatchObject({ code: 'connector_unknown' });
      await ctx.plugin(createConnectorPlugin(handle.adapter));
      expect((await ctx.connections.list(tenant, user))[0]?.connectionId).toBe(
        account.connectionId
      );
      expect(
        await ctx.connections.invoke(tenant, user, selection(account.connectionId), 'echo', {
          message: 'again'
        })
      ).toMatchObject({ echo: { message: 'again' } });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('refuses secret access without release authority and rolls back partial registrations', async () => {
    const ctx = new Context();
    const { adapter } = createInMemoryTestConnector();
    try {
      await ctx.plugin(createConnectionsPlugin({ store: new InMemoryCredentialStore() }));
      expect(() => ctx.connections.connector({ ...adapter, needsSecret: true })).toThrow(
        /trusted release/
      );
      const dispose = ctx.connections.service.registerAdapter(adapter);
      expect(() => ctx.connections.connector(adapter)).toThrow(/unique/);
      expect(ctx.connections.registry.connectorOf(adapter.id)).toBeNull();
      expect(ctx.connections.service.personalConnectorOf(adapter.id)).toBe(adapter);
      dispose();
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('registers device protocols without a service credential vault and retracts cached ports on unload', async () => {
    const ctx = new Context();
    const composition = openComposition(ctx, personalLocalProfile);
    const host = await composition.mount({
      name: '@keeco/plugins/connections',
      plugin: createConnectionsPlugin({ store: null, resolveAccountId })
    });
    const lease = vi.fn(async () => true);
    const provider: ManagedConnectorProvider<{ lease(): Promise<boolean> }> = {
      id: 'devices',
      title: 'Devices',
      kind: 'device',
      authentication: 'pairing',
      port: { lease },
      list: async () => []
    };
    await composition.mountAll([
      {
        name: '@keeco/plugins/starmap',
        plugin: createStarmapPlugin({ device: createConnectorPlugin(provider) })
      }
    ]);
    await composition.setEnabled('keeco-starmap', true);
    const port = ctx.connections.managementPort<typeof provider.port>('devices');
    try {
      const { supply } = await readHostBundle('starmap');
      composition.verifyCapabilities(['keeco-starmap'], releasePluginDeclaration(supply)!);
      expect(ctx.connections.catalog()).toEqual([
        expect.objectContaining({ connectorId: 'devices', kind: 'device', operations: [] })
      ]);
      expect(await port.lease()).toBe(true);
      await composition.setEnabled('keeco-starmap', false);
      expect(ctx.connections.catalog()).toEqual([]);
      expect(() => port.lease()).toThrow(/removed/);
      expect(lease).toHaveBeenCalledTimes(1);
    } finally {
      await host.dispose();
      await composition.dispose();
    }
  });

  it('rejects a duplicate provider definition without replacing the active definition', () => {
    const f = fixture();
    expect(() => f.service.registerAdapter(createInMemoryTestConnector().adapter)).toThrow(
      /unique/
    );
    expect(f.service.personalConnectorOf('test-service')).toBe(f.handle.adapter);
  });

  it('selects an account from the task binding, even when several accounts expose the same tools', async () => {
    const f = fixture();
    const first = await connect(f.service, { accountLabel: 'first' });
    const second = await connect(f.service, { accountLabel: 'second' });
    await expect(
      f.service.select(tenant, user, 'test-service', ['echo'], second.connectionId)
    ).resolves.toMatchObject({ accountLabel: 'second' });
    await expect(f.service.select(tenant, user, 'test-service', ['echo'])).rejects.toMatchObject({
      code: 'connector_account_selection_required'
    });
    await f.service.disconnect(tenant, user, first.connectionId);
    await expect(f.service.select(tenant, user, 'test-service', ['echo'])).resolves.toMatchObject({
      connectionId: second.connectionId
    });
    await expect(f.service.select(tenant, other, 'test-service', ['echo'])).rejects.toMatchObject({
      code: 'connector_connection_required'
    });
  });

  it.each([newEntityId(), 'acct:usr_0123456789abcdef01234567'])(
    'preserves authoritative account ownership %s and validates the current principal',
    async (accountId) => {
      const f = fixture();
      const service = new ConnectionsService({
        store: f.store,
        adapters: [f.handle.adapter],
        resolveAccountId: async (_tenant, member) =>
          [user, other].includes(member) ? accountId : null
      });
      const connection = await connect(service);
      expect(connection.ownerAccountId).toBe(accountId);
      expect(connection).not.toHaveProperty('ownerUserId');
      await expect(
        service.authorizeUse(tenant, other, selection(connection.connectionId))
      ).resolves.toMatchObject({ ownerAccountId: accountId });
      await expect(
        service.authorizeUse(tenant, newEntityId(), selection(connection.connectionId))
      ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    }
  );

  it('does not refresh another person’s credential, including an organization-shared connection', async () => {
    const f = fixture();
    const account = await f.service.connect({
      tenantId: tenant,
      userId: user,
      connectorId: 'test-service',
      visibility: 'organization',
      account: {}
    });
    await expect(f.service.refresh(tenant, other, account.connectionId)).rejects.toMatchObject({
      code: 'connector_unauthorized'
    });
    expect(f.handle.controller.refreshCount()).toBe(0);
    await expect(f.service.refresh(tenant, user, account.connectionId)).resolves.toMatchObject({
      status: 'active'
    });
  });

  it('checks revocation and operation binding before revealing credentials to the adapter', async () => {
    const f = fixture();
    const account = await connect(f.service);
    await expect(
      f.service.invoke(tenant, user, selection(account.connectionId), 'submit', {})
    ).rejects.toMatchObject({ code: 'connector_scope_insufficient' });
    await f.service.disconnect(tenant, user, account.connectionId);
    await expect(
      f.service.invoke(tenant, user, selection(account.connectionId), 'echo', {})
    ).rejects.toMatchObject({ code: 'connector_revoked' });
    expect(f.handle.controller.invokeCount()).toBe(0);
    const [entry] = await f.store.listRecords(tenant);
    expect(await f.store.readRecord(tenant, entry!.key)).toMatchObject({
      credential: null,
      status: 'revoked'
    });
    expect('credentialOf' in f.service).toBe(false);
    expect(JSON.stringify(await f.service.list(tenant, user))).not.toContain('test-token');
  });

  it('coalesces refreshes after two calls observe the same expired credential generation', async () => {
    const store = new InMemoryCredentialStore();
    const arrived = gate<void>();
    let initialCalls = 0;
    const handle = createInMemoryTestConnector();
    const adapter: PersonalConnectorDefinition = {
      ...handle.adapter,
      personalGrant: {
        ...handle.adapter.personalGrant,
        async invoke(operation, credential, input, context) {
          if (++initialCalls <= 2) {
            if (initialCalls === 2) arrived.resolve();
            await arrived.promise;
          }
          return handle.adapter.personalGrant.invoke(operation, credential, input, context);
        }
      }
    };
    const service = new ConnectionsService({
      resolveAccountId,
      store,
      adapters: [adapter]
    });
    const account = await connect(service);
    handle.controller.rotateTokens();
    await Promise.all(
      [1, 2].map(() => service.invoke(tenant, user, selection(account.connectionId), 'echo', {}))
    );
    expect(handle.controller.refreshCount()).toBe(1);
    expect(handle.controller.invokeCount()).toBe(4);
  });

  it('never retries a write with uncertain effects after token expiry', async () => {
    const f = fixture();
    const account = await connect(f.service);
    f.handle.controller.rotateTokens();
    await expect(
      f.service.invoke(tenant, user, selection(account.connectionId, ['submit']), 'submit', {})
    ).rejects.toMatchObject({ code: 'connector_effect_unknown', tokenExpired: false });
    expect(f.handle.controller.invokeCount()).toBe(1);
    expect(f.handle.controller.refreshCount()).toBe(0);
  });

  it('aborts a pending invocation when the provider is unloaded', async () => {
    const started = gate<void>();
    let signal: AbortSignal | undefined;
    const handle = createInMemoryTestConnector();
    const adapter: PersonalConnectorDefinition = {
      ...handle.adapter,
      personalGrant: {
        ...handle.adapter.personalGrant,
        async invoke(_operation, _credential, _input, context) {
          signal = context.signal;
          started.resolve();
          return new Promise(() => {});
        }
      }
    };
    const service = new ConnectionsService({
      resolveAccountId,
      store: new InMemoryCredentialStore()
    });
    const release = service.registerAdapter(adapter);
    const account = await connect(service);
    const result = service.invoke(tenant, user, selection(account.connectionId), 'echo', {});
    const assertion = expect(result).rejects.toMatchObject({ code: 'connector_canceled' });
    await started.promise;
    release();
    await assertion;
    expect(signal?.aborted).toBe(true);
  });

  it('cancels the adapter on timeout and suppresses late results', async () => {
    let signal: AbortSignal | undefined;
    const handle = createInMemoryTestConnector();
    const adapter: PersonalConnectorDefinition = {
      ...handle.adapter,
      personalGrant: {
        ...handle.adapter.personalGrant,
        async invoke(_op, _cred, _input, context) {
          signal = context.signal;
          return new Promise(() => {});
        }
      }
    };
    const service = new ConnectionsService({
      resolveAccountId,
      store: new InMemoryCredentialStore(),
      adapters: [adapter]
    });
    const account = await connect(service);
    await expect(
      service.invoke(tenant, user, selection(account.connectionId), 'echo', {}, {}, 20)
    ).rejects.toMatchObject({ code: 'connector_timeout' });
    expect(signal?.aborted).toBe(true);
  });

  it('does not return provider exception secrets from invoke or HTTP connect', async () => {
    const token = 'secret-token-must-not-be-in-responses';
    const handle = createInMemoryTestConnector();
    const adapter: PersonalConnectorDefinition = {
      ...handle.adapter,
      personalGrant: {
        ...handle.adapter.personalGrant,
        invoke: async () => {
          throw new Error(token);
        }
      }
    };
    const service = new ConnectionsService({
      resolveAccountId,
      store: new InMemoryCredentialStore(),
      adapters: [adapter]
    });
    const account = await connect(service);
    await expect(
      service.invoke(tenant, user, selection(account.connectionId), 'echo', {})
    ).rejects.toThrow('External service request failed');
    const app = Fastify();
    registerConnectorRoutes(app, {
      connections: service,
      resolveActor: () => ({ tenantId: tenant, userId: user })
    });
    vi.spyOn(adapter.personalGrant, 'connect').mockRejectedValue(new Error(token));
    try {
      const result = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: { connectorId: 'test-service', account: {} }
      });
      expect(result.statusCode).toBe(500);
      expect(result.body).not.toContain(token);
    } finally {
      await app.close();
    }
  });

  it('serves the canonical connection lifecycle', async () => {
    const f = fixture();
    const app = Fastify();
    registerConnectorRoutes(app, {
      connections: f.service,
      resolveActor: () => ({ tenantId: tenant, userId: user })
    });
    try {
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/connections',
        payload: { connectorId: 'test-service', account: { accountLabel: 'Research' } }
      });
      expect(created.statusCode).toBe(201);
      const connection = created.json().connection;
      expect(connection.ownerAccountId).toBe(user);
      expect(connection).not.toHaveProperty('ownerUserId');
      expect(connection).not.toHaveProperty('authorizationId');
      expect(created.body).not.toContain('test-token');
      const list = await app.inject({ url: '/api/v1/connections' });
      expect(list.json().connections).toHaveLength(1);
      const removed = await app.inject({
        method: 'POST',
        url: `/api/v1/connections/${connection.connectionId}/disconnect`
      });
      expect(removed.json().connection.status).toBe('revoked');
      expect((await app.inject({ url: '/api/v1/connector-authorizations' })).statusCode).toBe(404);
      expect((await app.inject({ url: '/api/v1/connections' })).json().connections[0].kind).toBe(
        'service'
      );
    } finally {
      await app.close();
    }
  });

  it('enforces refresh ownership through the HTTP route', async () => {
    const f = fixture();
    const account = await connect(f.service);
    const app = Fastify();
    registerConnectorRoutes(app, {
      connections: f.service,
      resolveActor: () => ({ tenantId: tenant, userId: other })
    });
    try {
      const result = await app.inject({
        method: 'POST',
        url: `/api/v1/connections/${account.connectionId}/refresh`
      });
      expect(result.statusCode).toBe(403);
      expect(f.handle.controller.refreshCount()).toBe(0);
    } finally {
      await app.close();
    }
  });
});

it('retains unknown authorization provenance on legacy rows after listing', async () => {
  const { service } = fixture();
  const legacy = await connect(service);
  expect(legacy.authorizationMethod).toBeUndefined();
  expect((await service.list(tenant, user))[0]?.authorizationMethod).toBeUndefined();
  service.close();
});
