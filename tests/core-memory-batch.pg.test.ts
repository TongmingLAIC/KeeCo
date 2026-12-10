import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { CallGate, CoreMemory, type MemoryScopeAccess } from '@keeco/memory';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'batch memory reads preserve aggregation and tombstones, and recheck every scope before returning',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = `memory_batch_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database!, schema }, () => {});
    const scopes: MemoryScopeAccess[] = [
      { kind: 'global', id: 'public', label: 'Global', writable: false },
      { kind: 'personal', id: newEntityId(), label: 'Personal', writable: true },
      { kind: 'agent', id: newEntityId(), label: 'Agent', writable: true }
    ];
    const authority = { scopes: vi.fn(async () => scopes) };
    const memory = new CoreMemory(postgresEngine(pool), authority, new CallGate());
    try {
      await migrateTestSchema(pool, schema);
      const insert = async (
        scope: MemoryScopeAccess,
        title: string,
        body: string | null,
        revision: number,
        deleted: boolean,
        updated: string,
        privateRecord = false
      ) => {
        const id = newEntityId();
        await pool.query(
          `INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision,deleted,enabled,private,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,NOT $7,$8,$9,$9)`,
          [id, scope.kind, scope.id, title, body, revision, deleted, privateRecord, updated]
        );
        return id;
      };
      const first = await insert(scopes[0]!, 'First', 'one', 2, false, '2026-10-15T00:00:00Z');
      await insert(scopes[0]!, 'Second', 'two', 3, false, '2026-10-16T00:00:00Z');
      await insert(scopes[0]!, 'Removed', null, 8, true, '2026-10-17T00:00:00Z');
      await insert(scopes[1]!, 'Old tombstone', null, 4, true, '2026-10-15T00:00:00Z', true);
      const tombstone = await insert(
        scopes[1]!,
        'Latest tombstone',
        null,
        5,
        true,
        '2026-10-16T00:00:00Z',
        true
      );
      const result = await memory.currentMany({}, scopes);
      expect(authority.scopes).toHaveBeenCalledTimes(2);
      expect(result).toEqual([
        expect.objectContaining({
          id: first,
          body: '# First\n\none\n\n# Second\n\ntwo',
          revision: 5,
          deleted: false,
          enabled: true
        }),
        expect.objectContaining({
          id: tombstone,
          body: null,
          revision: 5,
          deleted: true,
          private: true
        }),
        null
      ]);
      expect(await memory.current({}, scopes[0]!)).toEqual(result[0]);
      expect(await memory.document({}, scopes[1]!)).toMatchObject({
        memory: { text: '' },
        enabled: true,
        revision: 5
      });
      await expect(
        memory.currentMany({}, [...scopes, { kind: 'personal', id: newEntityId() }])
      ).rejects.toThrow('memory_denied');
      authority.scopes.mockResolvedValueOnce(scopes).mockResolvedValueOnce(scopes.slice(0, 1));
      await expect(memory.currentMany({}, scopes)).rejects.toThrow('memory_denied');
    } finally {
      memory.close();
      await memory.drain();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60000
);
