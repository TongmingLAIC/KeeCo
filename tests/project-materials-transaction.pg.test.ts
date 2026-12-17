import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqlDocumentStore, createDocumentContentStore, documentDigest } from '@keeco/document';
import { afterEach, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, pgTransaction, postgresEngine } from '@keeco/storage';
import { AccountIdentityService, LoginThrottle } from '@keeco/identity';
import { pgProjects, SqlProjectMaterials } from '@keeco/session';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema,
  testDatabaseConfigPath
} from './helpers/bounded-test-database.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(maxConnections: number) {
  const config = await loadConfig(testDatabaseConfigPath);
  if (!config.database) throw new Error('Independent test PostgreSQL is required');
  const schema = `materials_transaction_${randomBytes(8).toString('hex')}`;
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
  const directory = await mkdtemp(resolve(tmpdir(), 'keeco-materials-transaction-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  await migrateTestSchema(pool, schema);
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
  const actor = { tenantId: registered.tenantId, userId: row.rows[0]!.owner_user_id };
  const projects = pgProjects(pool);
  const project = await projects.create(actor, {
    name: 'Materials',
    description: '',
    commandKey: 'original'
  });
  const documents = new SqlDocumentStore(
    postgresEngine(pool),
    createDocumentContentStore({ directory, s3: null })
  );
  const documentId = newEntityId();
  const commit = async (content: string, key: string) => {
    const bytes = Buffer.from(content);
    await documents.transact(actor, documentId, key, documentDigest(bytes), async (tx) => {
      await tx.commit({
        id: documentId,
        version: tx.current().version + 1,
        content: bytes,
        digest: documentDigest(bytes),
        format: 'markdown',
        sourceName: 'Original.md'
      });
      return null;
    });
  };
  await commit('Original', 'v1');
  return {
    pool,
    actor,
    project,
    documentId,
    commit,
    documents,
    materials: new SqlProjectMaterials(projects),
    resolveDocument: (id: string) => documents.readDocument(actor, id, 0)
  };
}

it.each(['add', 'remove', 'repin'] as const)(
  'rolls back material %s and its receipt on final authorization rejection',
  async (operation) => {
    const w = await world(2);
    const add = (commandKey: string) =>
      w.materials.add(
        w.actor,
        w.project.id,
        { documentId: w.documentId, commandKey },
        w.resolveDocument
      );
    const retained = operation === 'add' ? null : await add('retained');
    if (operation === 'repin') await w.commit('Second revision', 'v2');
    const before = await w.materials.list(w.actor, w.project.id);
    const receipts = (await w.pool.query('SELECT * FROM project_material_commands')).rows;
    await expect(
      pgTransaction(w.pool, async () => {
        if (operation === 'remove') await w.materials.remove(w.actor, w.project.id, retained!.id);
        else await add('rejected');
        throw new Error('final_authorization_denied');
      })
    ).rejects.toThrow('final_authorization_denied');
    expect(await w.materials.list(w.actor, w.project.id)).toEqual(before);
    expect((await w.pool.query('SELECT * FROM project_material_commands')).rows).toEqual(receipts);
    expect((await w.documents.readDocument(w.actor, w.documentId, 0)).content.toString()).toBe(
      operation === 'repin' ? 'Second revision' : 'Original'
    );
  },
  30000
);

it('uses the original single connection for document resolution, material pinning and removal', async () => {
  const w = await world(1);
  await expect(
    pgTransaction(w.pool, async () => {
      const input = { documentId: w.documentId, commandKey: 'single' };
      const added = await w.materials.add(w.actor, w.project.id, input, w.resolveDocument);
      expect(added).toMatchObject({
        documentId: w.documentId,
        pinnedVersion: 1,
        source: 'current'
      });
      expect(await w.materials.add(w.actor, w.project.id, input, w.resolveDocument)).toEqual(added);
      expect(await w.materials.list(w.actor, w.project.id)).toEqual([added]);
      await w.materials.remove(w.actor, w.project.id, added.id);
      expect(await w.materials.list(w.actor, w.project.id)).toEqual([
        expect.objectContaining({ id: added.id, lifecycle: 'removed' })
      ]);
      throw new Error('final_authorization_denied');
    })
  ).rejects.toThrow('final_authorization_denied');
  expect(await w.materials.list(w.actor, w.project.id)).toEqual([]);
  expect((await w.pool.query('SELECT * FROM project_material_commands')).rows).toEqual([]);
  expect((await w.documents.readDocument(w.actor, w.documentId, 0)).content.toString()).toBe(
    'Original'
  );
}, 30000);

it.each(['list', 'add', 'remove'] as const)(
  'rejects deferred material %s after the original transaction closes',
  async (operation) => {
    const w = await world(1);
    const retained = await w.materials.add(
      w.actor,
      w.project.id,
      { documentId: w.documentId, commandKey: 'retained' },
      w.resolveDocument
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let result: Promise<unknown> | undefined;
    try {
      await pgTransaction(w.pool, async () => {
        result = gate
          .then(async () => {
            if (operation === 'list') return w.materials.list(w.actor, w.project.id);
            if (operation === 'remove')
              return w.materials.remove(w.actor, w.project.id, retained.id);
            return w.materials.add(
              w.actor,
              w.project.id,
              { documentId: w.documentId, commandKey: 'late' },
              w.resolveDocument
            );
          })
          .then(
            (value) => ({ value }),
            (error: unknown) => ({ error })
          );
      });
      release();
      expect(await result).toMatchObject({ error: { message: 'pg_transaction_closed' } });
      expect(await w.materials.list(w.actor, w.project.id)).toEqual([retained]);
      expect(
        (await w.pool.query('SELECT command_key FROM project_material_commands')).rows
      ).toEqual([{ command_key: 'retained' }]);
    } finally {
      release();
      await result;
    }
  },
  30000
);
