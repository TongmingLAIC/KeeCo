import { migrateTestSchema, dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { CallGate, CoreMemory, type MemoryScopeAccess } from '@keeco/memory';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'keeps one Markdown per scope, whole-document versions and atomic command history',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    const schema = 'markdown_' + randomBytes(8).toString('hex');
    const pool = createPool({ ...config.database!, schema }, () => {}, 'keeco-local');
    const scopes: MemoryScopeAccess[] = (
      ['global', 'personal', 'team', 'agent', 'project'] as const
    ).map((kind) => ({ kind, id: newEntityId(), label: kind, writable: true }));
    const core = new CoreMemory(
      postgresEngine(pool),
      {
        async scopes(permitted: boolean) {
          return permitted ? scopes : [];
        }
      },
      new CallGate()
    );
    try {
      await migrateTestSchema(pool, schema);
      for (const scope of scopes) {
        const write = (commandId: string, text: string, enabled = true) =>
          core.saveDocument(true, {
            commandId,
            scope: { kind: scope.kind, id: scope.id },
            memory: { text },
            enabled
          });
        const first = await write('create', '# Markdown\n\n原文');
        const next = await write('update', '# Markdown\n\n更新正文');
        expect(next).toMatchObject({ id: first.id, revision: 2 });
        expect(await write('update', '# Markdown\n\n更新正文')).toMatchObject({
          ...next,
          replayed: true
        });
        await expect(write('update', '不同内容')).rejects.toThrow('memory_conflict');
        expect(await core.document(true, scope)).toMatchObject({
          memory: { text: '# Markdown\n\n更新正文' },
          revision: 2
        });
        expect(
          (await core.history(true, scope)).map((item) => [
            item.revision,
            item.memory.text,
            item.commandId
          ])
        ).toEqual([
          [2, '# Markdown\n\n更新正文', 'update'],
          [1, '# Markdown\n\n原文', 'create']
        ]);
        await write('disable', '# Markdown\n\n更新正文', false);
        expect(await core.document(true, scope)).toMatchObject({
          enabled: false,
          memory: { text: '# Markdown\n\n更新正文' }
        });
        await Promise.all([write('parallel-a', 'A'), write('parallel-b', 'B')]);
        expect(await core.list(true, scope)).toHaveLength(1);
        expect(await core.document(true, scope)).toMatchObject({ revision: 5 });
        await write('clear', '');
        expect(await core.document(true, scope)).toMatchObject({
          memory: { text: '' },
          revision: 6
        });
        const forgotten = await core.forget(true, { commandId: 'forget', scope });
        expect(forgotten).toMatchObject({ id: first.id, revision: 7 });
        expect(await core.forget(true, { commandId: 'forget', scope })).toMatchObject({
          replayed: true
        });
        expect(
          (await core.history(true, scope)).every(
            (entry) => entry.memory.text === '' && entry.erased
          )
        ).toBe(true);
        expect(await core.history(true, scope)).toHaveLength(7);
        expect(await write('remember-again', '重新记住')).toMatchObject({
          id: first.id,
          revision: 8
        });
        await expect(core.document(false, scope)).rejects.toThrow('memory_denied');
        await expect(core.history(false, scope)).rejects.toThrow('memory_denied');
      }
      const scope = scopes[1]!;
      // Existing split contents remain visible and are consolidated only on explicit save.
      const legacyId = newEntityId();
      await pool.query(
        `INSERT INTO memory_records(id,scope_kind,scope_id,title,body,revision,private)
      VALUES($1,'personal',$2,'原有标题','旧正文',1,true)`,
        [legacyId, scope.id]
      );
      const before = await core.document(true, scope);
      expect(before.memory.text).toContain('旧正文');
      expect(before.private).toBe(true);
      const saved = await core.saveDocument(true, {
        commandId: 'consolidate',
        scope,
        memory: before.memory,
        enabled: before.enabled,
        private: before.private
      });
      expect(await core.list(true, scope)).toHaveLength(1);
      expect(await core.document(true, scope)).toMatchObject({
        memory: before.memory,
        private: true
      });
      const history = await core.history(true, scope);
      expect(history[0]).toMatchObject({
        revision: saved.revision,
        memory: before.memory,
        commandId: 'consolidate'
      });
      expect(history[1]!.memory.text).toContain('旧正文');
    } finally {
      core.close();
      await core.drain();
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  30000
);
