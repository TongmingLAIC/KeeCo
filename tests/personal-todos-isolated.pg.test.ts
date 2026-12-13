import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { RunningAgents } from '../apps/api/src/running-agents.js';
import { PersonalTodos } from '../apps/api/src/personal-todos.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';
it.skipIf(!existsSync('.local/test-database.yaml'))(
  'runs the real PostgreSQL migration and account task contract in a disposable schema',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Independent test database required');
    const schema = 'home_todos_' + randomBytes(8).toString('hex');
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const owner = newEntityId(),
        other = newEntityId();
      await pool.query('INSERT INTO identity_accounts(id) VALUES($1),($2)', [owner, other]);
      expect(
        await RunningAgents.postgres(pool).read(newEntityId(), {
          tenantId: newEntityId(),
          userId: owner
        })
      ).toEqual([]);
      const service = PersonalTodos.postgres(pool);
      const todo = await service.create(owner, { title: '季度回顾', commandKey: 'review' });
      expect((await service.create(owner, { title: '季度回顾', commandKey: 'review' })).id).toBe(
        todo.id
      );
      expect((await service.list(other)).todos).toEqual([]);
      await expect(
        service.update(other, todo.id, { title: todo.title, completed: true, expectedRevision: 1 })
      ).rejects.toThrow('不可访问');
      expect(
        await service.update(owner, todo.id, {
          title: todo.title,
          completed: true,
          expectedRevision: 1
        })
      ).toMatchObject({ completed: true, revision: 2 });
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  },
  120000
);
