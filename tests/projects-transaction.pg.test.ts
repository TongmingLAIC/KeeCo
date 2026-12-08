import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, pgTransaction } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { pgProjects, pgProjectFiles } from '@keeco/session';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(maxConnections: number) {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `projects_transaction_${randomBytes(8).toString('hex')}`;
  const pool = createPool(
    boundedTestDatabase({ ...config.database, maxConnections }, schema),
    () => {}
  );
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 60000,
    rememberMeTtlMs: 60000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60000 })
  });
  cleanup.push(async () => {
    accounts.close();
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  const registered = await accounts.register({
    email: 'projects-transaction@example.test',
    password: 'Projects-Transaction-Isolated-2026',
    ip: null,
    userAgent: null
  });
  const row = await pool.query<{ owner_user_id: string }>(
    'SELECT owner_user_id FROM identity_accounts WHERE id=$1',
    [registered.login.principal.authentication.accountId]
  );
  return {
    pool,
    actor: { tenantId: registered.tenantId, userId: row.rows[0]!.owner_user_id },
    projects: pgProjects(pool),
    files: pgProjectFiles(pool)
  };
}

const creation = { name: 'Original', description: '', commandKey: 'original' };

it('rolls back project creation and its command receipt on final authorization rejection', async () => {
  const w = await world(2);
  await expect(
    pgTransaction(w.pool, async () => {
      await w.projects.create(w.actor, creation);
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  expect((await w.pool.query('SELECT id FROM projects')).rows).toEqual([]);
  expect((await w.pool.query('SELECT project_id FROM project_commands')).rows).toEqual([]);
}, 30000);

it.each(['project', 'file'] as const)(
  'rolls back an existing %s mutation on final authorization rejection',
  async (operation) => {
    const w = await world(2);
    const project = await w.projects.create(w.actor, creation);
    await w.files.write(w.actor, project.id, {
      path: 'original.txt',
      content: 'Original',
      expectedVersion: 0
    });
    await expect(
      pgTransaction(w.pool, async () => {
        if (operation === 'project') {
          await w.projects.update(w.actor, project.id, {
            name: 'Rejected',
            description: '',
            lifecycle: 'active',
            expectedRevision: 1
          });
        } else {
          await w.files.write(w.actor, project.id, {
            path: 'original.txt',
            content: 'Rejected',
            expectedVersion: 1
          });
        }
        throw new Error('final_authorization_denied');
      })
    ).rejects.toThrow('final_authorization_denied');
    expect(await w.projects.get(w.actor, project.id)).toMatchObject({
      name: 'Original',
      revision: 1
    });
    expect(await w.files.read(w.actor, project.id, 'original.txt')).toMatchObject({
      text: 'Original',
      file: { version: 1 }
    });
  },
  30000
);

it('uses one original connection for project and file writes, reads and rollback', async () => {
  const w = await world(1);
  await expect(
    pgTransaction(w.pool, async () => {
      const project = await w.projects.create(w.actor, creation);
      expect((await w.projects.create(w.actor, creation)).id).toBe(project.id);
      expect((await w.projects.list(w.actor)).projects).toEqual([project]);
      expect(await w.projects.get(w.actor, project.id)).toEqual(project);
      await w.files.write(w.actor, project.id, {
        path: 'original.txt',
        content: 'Original',
        expectedVersion: 0
      });
      expect(await w.files.read(w.actor, project.id, 'original.txt')).toMatchObject({
        text: 'Original'
      });
      expect((await w.files.search(w.actor, project.id, { query: 'Original' })).hits).toHaveLength(
        1
      );
      expect(await w.files.aliveVersions(w.actor, project.id)).toEqual(
        new Map([['original.txt', 1]])
      );
      expect((await w.files.list(w.actor, project.id)).entries).toHaveLength(1);
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  expect((await w.pool.query('SELECT id FROM projects')).rows).toEqual([]);
  expect((await w.pool.query('SELECT id FROM project_files')).rows).toEqual([]);
  expect((await w.pool.query('SELECT project_id FROM project_commands')).rows).toEqual([]);
}, 30000);

it.each(['project read', 'project write', 'file read', 'file write'] as const)(
  'refuses deferred %s after its original transaction closes',
  async (operation) => {
    const w = await world(1);
    const project = await w.projects.create(w.actor, creation);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let result: Promise<unknown> | undefined;
    try {
      await pgTransaction(w.pool, async () => {
        result = gate
          .then(async () => {
            if (operation === 'project read') return w.projects.list(w.actor);
            if (operation === 'project write')
              return w.projects.create(w.actor, { ...creation, commandKey: 'late' });
            if (operation === 'file read') return w.files.aliveVersions(w.actor, project.id);
            return w.files.write(w.actor, project.id, {
              path: 'late.txt',
              content: 'Late',
              expectedVersion: 0
            });
          })
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          );
      });
      release();
      expect(await result).toMatchObject({ error: { message: 'pg_transaction_closed' } });
      expect((await w.projects.list(w.actor)).projects).toEqual([project]);
      expect(await w.files.aliveVersions(w.actor, project.id)).toEqual(new Map());
    } finally {
      release();
      await result;
    }
  },
  30000
);
