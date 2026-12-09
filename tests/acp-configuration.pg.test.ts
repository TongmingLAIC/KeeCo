import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AcpClientRole,
  SqlAcpProtocolStore,
  executionPrincipalFromTransport
} from '@keeco/protocol-acp';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
(existsSync(configPath) ? describe : describe.skip)(
  'ACP configuration durable isolated PostgreSQL',
  () => {
    it('round-trips a real peer request then reopens the persisted snapshot and incomplete intent', async () => {
      const config = await loadConfig(configPath);
      if (!config.database) throw new Error('Dedicated test database required');
      const schema = `acp_configuration_${randomBytes(8).toString('hex')}`;
      const pool = createPool({ ...config.database, schema }, () => {});
      const roles: AcpClientRole[] = [];
      try {
        await migrateTestSchema(pool, schema);
        const store = new SqlAcpProtocolStore(postgresEngine(pool, { detached: true }));
        const principal = {
          kind: 'user' as const,
          id: newEntityId(),
          tenantId: newEntityId(),
          workspaceId: newEntityId()
        };
        const deps = {
          protocolStore: store,
          authorization: {
            authenticate: async () => principal,
            authorize: async () => ({ allowed: true as const }),
            executionPrincipalOf: executionPrincipalFromTransport
          },
          registry: {
            get: async () => ({
              peerId: 'fixture',
              name: 'configuration peer',
              command: process.execPath,
              args: [
                fileURLToPath(new URL('./fixtures/acp-host/config-agent.mjs', import.meta.url))
              ],
              trust: 'first-party' as const
            }),
            list: async () => []
          },
          config: {
            clientInfo: { name: 'acceptance', version: '1' },
            allowFirstPartyTrustedHost: true
          }
        };
        const role = new AcpClientRole(deps);
        roles.push(role);
        const connection = await role.connect({ principal, peerId: 'fixture' });
        const { sessionId } = await connection.newSession('/tmp');
        const receipt = await connection.setConfiguration(sessionId, 'model', 'careful');
        expect(receipt.kind).toBe('confirmed');
        // Durable send-intent without a receipt models a host crash window; never replay it.
        const abandoned = await store.appendConfiguration({
          sessionKey: `c:fixture:${sessionId}`,
          connectionId: connection.connectionId,
          kind: 'requested',
          source: 'local',
          requestId: newEntityId(),
          configId: 'model',
          requestedValue: 'fast',
          options: null,
          matchesRequest: null,
          reason: null,
          now: new Date()
        });
        await role.close();
        const fresh = new AcpClientRole({
          ...deps,
          protocolStore: new SqlAcpProtocolStore(postgresEngine(pool, { detached: true }))
        });
        roles.push(fresh);
        const history = await fresh.configurationHistory({
          principal,
          peerId: 'fixture',
          sessionId
        });
        expect(history.options[0]?.currentValue).toBe('careful');
        expect(history.events.some((e) => e.id === receipt.id)).toBe(true);
        expect(history.unconfirmedRequests).toEqual([
          { requestId: abandoned.requestId, outcome: 'unknown' }
        ]);
        expect(history.available).toBe(false);
      } finally {
        await Promise.all(roles.map((role) => role.close()));
        await dropTestSchema(pool, schema);
        await pool.end();
      }
    }, 30000);
  }
);
