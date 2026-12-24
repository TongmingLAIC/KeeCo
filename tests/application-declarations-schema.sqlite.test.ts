import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';

const LEGACY = [
  {
    sql: `CREATE TABLE capability_call_declarations (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES agent_runs(id),
        call_id TEXT NOT NULL, generation INTEGER NOT NULL, binding_digest TEXT NOT NULL, writer_digest TEXT NOT NULL,
        capability TEXT NOT NULL, executor_key TEXT NOT NULL, record_json TEXT NOT NULL,
        UNIQUE(run_id,call_id,generation,binding_digest,writer_digest))`
  },
  ...['UPDATE', 'DELETE'].map((operation) => ({
    sql: `CREATE TRIGGER capability_call_declarations_${operation.toLowerCase()} BEFORE ${operation} ON capability_call_declarations BEGIN SELECT RAISE(ABORT,'application_declaration_immutable'); END`
  }))
];

const open = (db: SqliteDatabase) =>
  SqliteApplicationPermissionDeclarations.open(
    db,
    {
      getRun: async () => null,
      listCalls: async () => [],
      revalidateSessionRun: async () => ({ ok: true })
    },
    async () => null
  );

it('keeps legacy declarations, their order and immutability across reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-application-declarations-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.query('CREATE TABLE agent_runs (id TEXT PRIMARY KEY)');
    await db.query("INSERT INTO agent_runs VALUES ('run')");
    await db.migrate('capability-application-declarations', 1, LEGACY);
    // Insertion order differs from id order, so only the original row order can keep the listing.
    for (const [id, call] of [
      ['0000000c', 'tool:first'],
      ['0000000a', 'tool:second'],
      ['0000000b', 'tool:third']
    ] as const)
      await db.query(
        'INSERT INTO capability_call_declarations(id,owner_id,run_id,call_id,generation,binding_digest,writer_digest,capability,executor_key,record_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
        [
          id,
          'owner',
          'run',
          call,
          1,
          'binding',
          'writer',
          'todos.create',
          'builtin:assistant',
          JSON.stringify({ id, callId: call, argumentsDigest: `args:${call}`, scope: { call } })
        ]
      );
    const declarations = await open(db);
    await open(db);
    expect((await declarations.list('owner', null)).map((record) => record.id)).toEqual([
      '0000000b',
      '0000000a',
      '0000000c'
    ]);
    expect((await declarations.list('owner', 'builtin:other')).length).toBe(0);
    expect(
      (
        await db.query(
          'SELECT arguments_digest, scope_json FROM capability_call_declarations WHERE id=?',
          ['0000000a']
        )
      ).rows[0]
    ).toEqual({ arguments_digest: 'args:tool:second', scope_json: '{"call":"tool:second"}' });
    await expect(
      db.query("UPDATE capability_call_declarations SET record_json='{}' WHERE id='0000000a'")
    ).rejects.toThrow();
    await expect(
      db.query("DELETE FROM capability_call_declarations WHERE id='0000000a'")
    ).rejects.toThrow();
    expect(
      (await db.query('SELECT count(*) AS count FROM capability_call_declarations')).rows[0]
    ).toEqual({ count: 3 });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('refuses source-fenced work on a host without a lifetime fence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-application-declarations-'));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  try {
    await db.query('CREATE TABLE agent_runs (id TEXT PRIMARY KEY)');
    const declarations = await SqliteApplicationPermissionDeclarations.open(
      Object.assign(Object.create(db) as SqliteDatabase, { withLifecycleCommitGuard: undefined }),
      {
        getRun: async () => null,
        listCalls: async () => [],
        revalidateSessionRun: async () => ({ ok: true })
      },
      async () => null
    );
    const fenced = declarations as unknown as {
      withLifecycleCommitGuard(scope: unknown, task: () => Promise<number>): Promise<number>;
    };
    expect(() =>
      fenced.withLifecycleCommitGuard({ active: true, onDispose: () => () => {} }, async () => 1)
    ).toThrow('application_source_guard_unavailable');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
