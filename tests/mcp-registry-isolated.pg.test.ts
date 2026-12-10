import { PgRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { SqlMcpIntentStore } from '@keeco/protocol-mcp';
import { postgresEngine } from '@keeco/storage';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { accountCookie, accountWorld } from './helpers/account-world.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'discovers deployment services for both accounts and keeps their MCP client installations separate',
  async () => {
    const source = { name: 'LinkeeMem', url: 'https://memory.example.org/mcp' };
    const { app, pool, config } = await accountWorld(cleanup, 'mcp_registry', {
      mcp: { discovery: [source] },
      secrets: { masterKey: randomBytes(32).toString('base64') }
    });
    const login = async (email: string) => {
      const result = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email, password: 'Isolated-registry-login-123' }
      });
      expect(result.statusCode, result.body).toBe(201);
      return { cookie: accountCookie(result), origin: 'http://localhost' };
    };
    const owner = await login('first@example.test');
    const other = await login('second@example.test');
    const directory = async (headers: typeof owner) => {
      const response = await app.inject({ url: '/api/v1/standard-plugins/mcp-registry', headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().entries;
    };
    const discovered = { ...source, kind: 'discovered', role: 'client' };
    expect(await directory(owner)).toEqual(
      expect.arrayContaining([
        discovered,
        expect.objectContaining({ kind: 'embedded', role: 'server-and-client', name: 'LinkeeMem' })
      ])
    );
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/mcp-registrations',
      headers: owner,
      payload: {
        mcpServers: { [source.name]: { url: source.url } },
        idempotencyKey: 'register-memory'
      }
    });
    expect(registered.statusCode, registered.body).toBe(200);
    const connection = expect.objectContaining({
      kind: 'connection',
      installationId: registered.json().plugin.installationId,
      connected: false
    });
    expect(await directory(owner)).toContainEqual(connection);
    const snapshot = (
      await app.inject({
        url: '/api/v1/standard-plugins/installations/' + registered.json().plugin.installationId,
        headers: owner
      })
    ).json().installation;
    const me = (await app.inject({ url: '/api/v1/me', headers: owner })).json();
    const store = new SqlMcpIntentStore(postgresEngine(pool, { detached: true }));
    const runId = newEntityId();
    await store.admit({
      identity: newEntityId(),
      scope: [snapshot.tenantId, config.runtime.workspaceId, 'user', me.id],
      connectionId: newEntityId(),
      connectionRevision: '1',
      runId,
      callId: newEntityId(),
      attemptId: newEntityId(),
      generation: 1,
      toolName: 'private-read',
      requestDigest: 'private-digest',
      createdAt: new Date().toISOString()
    });
    const accountScope = { tenantId: snapshot.tenantId, workspaceId: config.runtime.workspaceId };
    const now = new Date();
    const runs = new PgRunStore(pool);
    await runs.submitRun({
      ...accountScope,
      runId,
      taskId: newEntityId(),
      authority: 'registry-test',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: 'private input',
      tools: ['memory.read'],
      budget: { maxCalls: 2, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      binding: null,
      principal: {
        ...accountScope,
        subject: { kind: 'user', id: me.id },
        source: 'http-session',
        delegatedBy: null
      },
      history: null,
      now
    });
    await pool.query(
      "INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent,receipt) VALUES($1,$2,$3,'memory.read','tool','completed',$4,$5)",
      [
        runId,
        newEntityId(),
        newEntityId(),
        { arguments: { private: 'private arguments' } },
        { outcome: 'succeeded', result: 'private result' }
      ]
    );
    const activity = async (headers: typeof owner) =>
      (await app.inject({ url: '/api/v1/standard-plugins/mcp-registry', headers })).json();
    expect((await activity(owner)).outbound).toContainEqual(
      expect.objectContaining({ runId, tool: 'private-read' })
    );
    const ownActivity = (await activity(owner)).outbound;
    expect(ownActivity).toContainEqual(
      expect.objectContaining({
        runId,
        connectionId: 'keeco.memory',
        tool: 'memory.read',
        state: 'succeeded'
      })
    );
    expect(JSON.stringify(ownActivity)).not.toMatch(/private (input|arguments|result)/);
    expect((await activity(other)).outbound).toEqual([]);
    expect((await activity(other)).local).toBeUndefined();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/standard-plugins/mcp-registry/framework',
          payload: { framework: 'codex', consent: true },
          headers: other
        })
      ).statusCode
    ).toBe(403);
    const install = await app.inject({
      method: 'POST',
      url: '/api/v1/standard-plugins/builtins/memory/install',
      headers: owner,
      payload: {}
    });
    expect(install.statusCode, install.body).toBe(200);
    expect(install.json().server).toEqual({ state: 'embedded' });
    expect(
      (
        await app.inject({ url: '/api/v1/standard-plugins/builtins/memory/server', headers: owner })
      ).json()
    ).toEqual({ state: 'embedded' });
    const memoryEntries = (await directory(owner)).filter(
      (entry: { serviceKey?: string; packageKey?: string }) =>
        entry.serviceKey === 'keeco.memory' || entry.packageKey === 'linkeemem'
    );
    expect(memoryEntries).toEqual([
      expect.objectContaining({ role: 'server-and-client', name: 'LinkeeMem' })
    ]);
    const independent = await directory(other);
    expect(independent).toContainEqual(discovered);
    expect(independent).not.toContainEqual(connection);
  },
  60000
);
