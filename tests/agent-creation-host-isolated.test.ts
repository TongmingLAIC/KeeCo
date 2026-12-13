import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { createPersonalLocalRoot } from './helpers/personal-local.js';

// Real host identity, HTTP hooks and SQLite. No model/provider is configured or called.
it('creates an agent with the resolved local owner in the actual isolated host', async () => {
  const root = await createPersonalLocalRoot('keeco-agent-creation-host-');
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    const socket = createServer();
    await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>((done, reject) =>
      socket.close((error) => (error ? reject(error) : done()))
    );
    const origin = `http://127.0.0.1:${port}`;
    const cookieName = `agent_creation_${randomBytes(6).toString('hex')}`;
    const key = randomBytes(32);
    host = await startPersonalLocal(
      configSchema.parse({
        server: { port },
        personal: { dataRoot: root.data },
        artifacts: { directory: root.artifacts },
        identity: { mode: 'local-default', localOrigin: origin, cookieName },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        hostKey: {
          id: 'isolated-agent-creation',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated-agent-creation', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-agent-creation'
    });
    const headers = { host: `127.0.0.1:${port}`, origin, cookie: `${cookieName}=${boot.token}` };
    const me = await host.app.inject({ url: '/api/v1/me', headers });
    expect(me.statusCode).toBe(200);
    const created = await host.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers,
      payload: {
        name: 'Owner-created agent',
        creationPrincipal: { kind: 'account', accountId: newEntityId() }
      }
    });
    expect(created.statusCode, created.body).toBe(201);
    const owner = await host.owners.current();
    expect(owner).not.toBeNull();
    const store = await openSqliteAgentPlatformStore(host.runtime.context.sqliteDatabase);
    const evidence = await store.getCreationEvidence(owner!.tenantId, created.json().id);
    expect(evidence).toMatchObject({
      authority: 'device',
      creator: { kind: 'local-owner', id: owner!.ownerId }
    });
    expect(
      (await host.runtime.context.sqliteDatabase.query('SELECT id FROM identity_accounts')).rows
    ).toEqual([]);
    const unauthorized = await host.app.inject({
      method: 'POST',
      url: '/api/v1/agents',
      headers: { host: headers.host, origin },
      payload: { name: 'Unproven' }
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(await store.listAgents(owner!.tenantId)).toHaveLength(1);
  } finally {
    await host?.close();
    await root.cleanup();
  }
}, 60_000);
