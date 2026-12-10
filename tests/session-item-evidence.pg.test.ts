import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { contentSourceInputSeq, pgSessionStore } from '@keeco/session';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const configPath = resolve('.local/test-database.yaml');
it.skipIf(!existsSync(configPath))(
  'reads exact bounded item metadata and detects any payload drift in PG',
  async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Missing test database');
    const schema = `item_evidence_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = pgSessionStore(pool),
        scope = { tenantId: 'tenant' };
      await store.createSession({
        ...scope,
        sessionId: 'session',
        workspaceId: 'ws',
        ownerType: 'human',
        ownerId: 'owner',
        title: '',
        now: new Date()
      });
      await store.foldItemEvent(scope, 'session', {
        itemId: 'item',
        kind: 'call',
        parentItemId: null,
        audience: 'members',
        throughSeq: 1,
        payload: {
          kind: 'tool',
          runId: 'run',
          callId: 'call',
          tool: 'tool',
          sourceInputSeq: null,
          inputSeq: 2,
          body: 'SECRET_BODY'.repeat(10_000)
        },
        now: new Date()
      });
      const query = vi.spyOn(pool, 'query');
      const ids = Array.from({ length: 1001 }, (_, i) => `missing-${i}`);
      const before = await store.readItemEvidence(scope, 'session', [...ids, 'item', 'item']);
      expect(query).toHaveBeenCalledTimes(4);
      expect(before).toHaveLength(1);
      expect(contentSourceInputSeq(before[0]!.payload)).toBe(2);
      expect(JSON.stringify(before)).not.toContain('SECRET_BODY');
      expect(JSON.stringify(before).length).toBeLessThan(1000);
      const raw = (await store.listItems(scope, 'session', { itemIds: ['item'] }))[0]!;
      const { fingerprint, payload, ...metadata } = before[0]!;
      const { payload: rawPayload, ...rawMetadata } = raw;
      expect(metadata).toEqual(rawMetadata);
      expect(payload).toMatchObject({
        kind: 'tool',
        runId: 'run',
        callId: 'call',
        tool: 'tool',
        inputSeq: 2
      });
      expect(contentSourceInputSeq(payload)).toBe(contentSourceInputSeq(rawPayload));
      expect(fingerprint).toMatch(/^row-sha256:[a-f0-9]{64}$/);
      expect((await store.readItemEvidence(scope, 'session', ['item']))[0]).toEqual(before[0]);
      expect(await store.readItemEvidence({ tenantId: 'other' }, 'session', ['item'])).toEqual([]);
      expect(await store.readItemEvidence(scope, 'other-session', ['item'])).toEqual([]);
      query.mockClear();
      expect(await store.readItemEvidence(scope, 'session', [])).toEqual([]);
      expect(query).not.toHaveBeenCalled();
      await pool.query("UPDATE session_items SET payload=payload || $1::jsonb WHERE id='item'", [
        { body: 'new' }
      ]);
      const changed = (await store.readItemEvidence(scope, 'session', ['item']))[0]!;
      expect(changed.revision).toBe(before[0]!.revision);
      expect(changed.payload).toEqual(before[0]!.payload);
      expect(changed.fingerprint).not.toBe(fingerprint);
      await pool.query("DELETE FROM session_items WHERE id='item'");
      expect(await store.readItemEvidence(scope, 'session', ['item'])).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  60_000
);
