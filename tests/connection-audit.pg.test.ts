import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { AuthorizationPortService, SqlAuthorizationAuditStore } from '@keeco/identity';
import { EgressService, SqlEgressAuditStore } from '@keeco/connections';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('persists authorization and both HTTP attempts of a real isolated 401 exchange in PostgreSQL', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `connection_audit_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const reader = createPool(database, () => {});
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization ?? '');
    res.statusCode = seen.length === 1 ? 401 : 200;
    res.end('{}');
  });
  const ctx = new Context();
  try {
    await migrate(pool, resolve('migrations'), schema);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('HTTP fixture address missing');
    const origin = `http://127.0.0.1:${address.port}`;
    const authStore = new SqlAuthorizationAuditStore(postgresEngine(pool));
    const port = new AuthorizationPortService(ctx, {
      hostAuthority: 'account',
      auditRequired: true,
      auditSink: (entry) => authStore.append(entry)
    });
    port.evaluator('fixture.resource', {
      authority: 'account',
      evaluate: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'v1',
        expiresAt: null,
        obligations: [{ kind: 'audit' }]
      })
    });
    const scope = { tenantId: newEntityId(), userId: newEntityId() };
    const connectionId = newEntityId();
    const decision = await port.authorize({
      principal: {
        kind: 'account',
        accountId: newEntityId(),
        scope,
        proof: { kind: 'session', sessionId: newEntityId() }
      },
      action: 'connector.invoke',
      resource: { type: 'fixture.resource', id: connectionId, scope }
    });
    expect(decision.effect).toBe('allow');
    const auditStore = new SqlEgressAuditStore(postgresEngine(pool));
    let revision = 1;
    const service = new EgressService(ctx, {
      auditRequired: true,
      auditSink: (entry) => auditStore.append(entry),
      refresh: {
        refresh: async () => {
          revision = 2;
          return {};
        }
      }
    });
    const fetch = service.bind({
      tenantId: scope.tenantId,
      connectionId,
      provider: {
        id: 'fixture',
        title: 'Fixture',
        appTypes: ['product'],
        clientTypes: ['public'],
        authMethods: [],
        scopes: {},
        endpoints: { origins: [origin] },
        hooks: {}
      },
      operation: {
        id: 'read',
        version: '1',
        title: 'Read',
        effect: 'none',
        requiredScopes: [],
        dataClasses: [],
        resourceType: 'fixture.resource',
        inputSchema: {},
        timeoutMs: 5000
      },
      call: {
        runId: newEntityId(),
        callId: newEntityId(),
        attemptId: newEntityId(),
        generation: 1
      },
      obligations: [{ kind: 'audit' }],
      authorizationDecisionId: decision.decisionId,
      credential: {
        read: async () => null,
        readSnapshot: async () => ({
          credential: { accessToken: `secret-${revision}` },
          revision,
          authorizationDecisionId: decision.decisionId
        })
      }
    });
    const response = await fetch(`${origin}/private?code=secret#fragment`);
    expect(response.status).toBe(200);
    await response.text();
    expect(seen).toEqual(['Bearer secret-1', 'Bearer secret-2']);
    expect((await reader.query('SELECT * FROM authorization_decisions')).rows).toHaveLength(1);
    const rows = (
      await reader.query('SELECT * FROM connection_egress_audit ORDER BY occurred_at,id')
    ).rows;
    expect(rows.map((row) => row.outcome)).toEqual([
      'prepared',
      'response',
      'prepared',
      'response'
    ]);
    expect(new Set(rows.map((row) => row.request_id)).size).toBe(1);
    expect(new Set(rows.map((row) => row.exchange_id)).size).toBe(2);
    expect(rows.every((row) => row.payload.authorizationDecisionId === decision.decisionId)).toBe(
      true
    );
    expect(JSON.stringify(rows)).not.toMatch(/secret|private|fragment/);
  } finally {
    await ctx.fiber.dispose();
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((done, reject) =>
        server.close((error) => (error ? reject(error) : done()))
      );
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
