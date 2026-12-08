import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { pgSessionStore } from '@keeco/session';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'imports independent history through the migrated PG Session owner without execution or identity replacement',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = 'peer_session_import_' + randomBytes(8).toString('hex');
    const pool = createPool(boundedTestDatabase(config.database, schema), () => {});
    try {
      await migrate(pool, resolve('migrations'), schema);
      const store = pgSessionStore(pool);
      const input = {
        sessionId: newEntityId(),
        tenantId: newEntityId(),
        workspaceId: newEntityId(),
        ownerType: 'human' as const,
        ownerId: newEntityId(),
        title: 'Imported history',
        now: new Date(),
        importOrigin: {
          version: 1 as const,
          sourceDeviceId: newEntityId(),
          sourceSessionId: newEntityId(),
          sourceVersion: 2,
          sourceDigest: 'sha256:' + 'a'.repeat(64),
          context: [
            {
              role: 'agent' as const,
              text: 'A historical response, not an instruction to execute',
              inputId: null
            }
          ]
        }
      };
      const first = await store.createSession(input);
      expect(first.importOrigin).toEqual(input.importOrigin);
      expect(first.mainRunId).toBeNull();
      expect((await store.createSession(input)).id).toBe(first.id);
      expect(
        (await store.getSession({ tenantId: input.tenantId }, first.id))?.importOrigin
      ).toEqual(input.importOrigin);
      await expect(store.createSession({ ...input, ownerId: newEntityId() })).rejects.toThrow(
        'identity_conflict'
      );
      await expect(
        store.createSession({ ...input, importOrigin: { ...input.importOrigin, sourceVersion: 3 } })
      ).rejects.toThrow('identity_conflict');
      await expect(
        store.createSession({ ...input, sessionId: input.importOrigin.sourceSessionId })
      ).rejects.toThrow('identity_conflict');
      const original = { ...input, sessionId: newEntityId(), importOrigin: undefined };
      const { importOrigin: _, ...ordinary } = original;
      await store.createSession(ordinary);
      await expect(
        store.createSession({ ...input, sessionId: ordinary.sessionId })
      ).rejects.toThrow('identity_conflict');
      expect((await pool.query('SELECT count(*)::int AS n FROM agent_runs')).rows[0].n).toBe(0);
      expect((await pool.query('SELECT count(*)::int AS n FROM session_inputs')).rows[0].n).toBe(0);
      expect(
        (await store.listMemberships({ tenantId: input.tenantId }, first.id)).map(
          (member) => member.principalId
        )
      ).toEqual([input.ownerId]);
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  90000
);
