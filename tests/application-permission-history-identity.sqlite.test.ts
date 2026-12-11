import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import { type ApplicationDependencyParent } from '@keeco/execution-plane';
import { historicalFixture } from './helpers/application-permission-dependencies.js';

it('consumes the original declaration from a completed Run through current Session history and permissions', async () => {
  const selected: { access: string; source: string; sourceStatus: string }[] = [];
  const f = await historicalFixture(async (accessRun, sourceRun) => {
    selected.push({ access: accessRun.id, source: sourceRun.id, sourceStatus: sourceRun.status });
    return {
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: createHash('sha256').update('original historical source').digest('hex'),
      withRead: async (task) => task()
    };
  });
  try {
    let consumed = 0;
    const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
      const parent = f.parent(entries[0]!, scope!);
      await f.permissions.withApplicationCallDependencies(f.accessRun, parent, async () => {
        await f.permissions.assertApplicationDependency(
          f.accessRun,
          parent,
          'workspace.files.read',
          f.leaf
        );
        consumed++;
      });
      return [true];
    });
    await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).resolves.toEqual(
      f.source
    );
    expect(consumed).toBe(1);
    expect(selected).toEqual([
      { access: f.accessRun.id, source: f.run.id, sourceStatus: 'succeeded' }
    ]);
    expect(
      (await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).map(
        (record) => record.runId
      )
    ).toEqual([f.run.id]);
    await f.grant('deny');
    await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow();
    expect(consumed).toBe(1);
  } finally {
    await f.close();
  }
}, 60000);

it('fences historical source selection SQL when its original Session reader callback has ended', async () => {
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const f = await historicalFixture(async () => {
    entered();
    await wait;
    await f.db.query("INSERT INTO test_historical_effects VALUES('escaped')");
    return {
      dependencies: [{ capability: 'workspace.files.read', arguments: f.leaf }],
      sourceDigest: 'original source',
      withRead: async (task) => task()
    };
  });
  let child: Promise<unknown> | undefined;
  try {
    await f.db.query('CREATE TABLE test_historical_effects(value TEXT)');
    const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
      child = f.permissions
        .withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => 'consumed'
        )
        .then(
          () => 'unexpected success',
          (error: unknown) => error
        );
      await ready;
      return [true];
    });
    await reader.read(f.accessRun, f.source.reference, f.source.digest);
    release();
    expect(await child).toBeInstanceOf(Error);
    expect((await f.db.query('SELECT * FROM test_historical_effects')).rows).toEqual([]);
  } finally {
    release();
    await child;
    await f.close();
  }
}, 60000);

it.each([
  'scope',
  'receipt',
  'source',
  'arguments',
  'source-binding',
  'source-session',
  'source-owner',
  'current-status'
] as const)(
  'rejects historical %s substitution before selecting any original resource',
  async (change) => {
    let selections = 0,
      consumed = false,
      applied = false;
    const f = await historicalFixture(async () => {
      selections++;
      return {
        dependencies: [
          { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
        ],
        sourceDigest: 'original historical source',
        withRead: async (task) => task()
      };
    });
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        const parent = f.parent(entries[0]!, scope!);
        if (parent.origin.kind !== 'historical') throw new Error('historical parent required');
        if (change === 'scope') parent.origin.sourceScope = { ...scope! };
        if (change === 'receipt')
          parent.origin.evidence = {
            ...f.evidence,
            result: { content: '{}', encoding: 'stored-json' }
          };
        if (change === 'source') parent.origin.source = { ...entries[0]!, runId: f.accessRun.id };
        if (change === 'arguments') parent.arguments = { question: 'Read another source' };
        if (change === 'source-binding') {
          const binding = buildExecutionBinding({
            ...f.run.binding!,
            budget: { ...f.run.binding!.budget, maxCalls: 12 }
          });
          await f.db.query('UPDATE agent_runs SET binding=? WHERE id=?', [
            JSON.stringify(binding),
            f.run.id
          ]);
        }
        if (change === 'source-session') {
          const other = await f.sessions.store.createSession({
            sessionId: newEntityId(),
            tenantId: f.owner.tenantId,
            workspaceId: 'personal',
            ownerType: 'human',
            ownerId: f.owner.userId,
            title: 'isolated other history',
            now: new Date()
          });
          await f.db.query('UPDATE agent_runs SET session_id=? WHERE id=?', [other.id, f.run.id]);
        }
        if (change === 'source-owner')
          await f.db.query(
            "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id',?) WHERE id=?",
            [f.accessRun.id, f.run.id]
          );
        if (change === 'current-status')
          await f.db.query("UPDATE agent_runs SET status='canceled' WHERE id=?", [f.accessRun.id]);
        applied = true;
        await f.permissions.withApplicationCallDependencies(f.accessRun, parent, async () => {
          consumed = true;
        });
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow();
      expect(applied).toBe(true);
      expect(selections).toBe(0);
      expect(consumed).toBe(false);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['missing', 'null', 'broader'] as const)(
  'refuses a %s historical selector without substituting the live selection',
  async (mode) => {
    let selections = 0,
      consumed = false;
    const f = await historicalFixture(
      mode === 'missing'
        ? undefined
        : async () => {
            selections++;
            return mode === 'null'
              ? null
              : {
                  dependencies: [
                    {
                      capability: 'workspace.files.read',
                      arguments: { path: 'reports/not-declared.csv' }
                    }
                  ],
                  sourceDigest: 'historical source',
                  withRead: async (task) => task()
                };
          }
    );
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => {
            consumed = true;
          }
        );
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
        mode === 'broader'
          ? 'application_dependency_declaration_required'
          : 'application_historical_source_unavailable'
      );
      expect(selections).toBe(mode === 'missing' ? 0 : 1);
      expect(consumed).toBe(false);
    } finally {
      await f.close();
    }
  },
  60000
);

it('refuses reuse of a historical scope after its original reader returns', async () => {
  let selections = 0,
    saved: ApplicationDependencyParent | undefined;
  const f = await historicalFixture(async () => {
    selections++;
    return {
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: 'historical source',
      withRead: async (task) => task()
    };
  });
  try {
    const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
      saved = f.parent(entries[0]!, scope!);
      await f.permissions.withApplicationCallDependencies(
        f.accessRun,
        saved,
        async () => 'original'
      );
      return [true];
    });
    await reader.read(f.accessRun, f.source.reference, f.source.digest);
    expect(selections).toBe(1);
    await expect(
      f.permissions.withApplicationCallDependencies(f.accessRun, saved!, async () => 'escaped')
    ).rejects.toThrow('session_evidence_source_scope_required');
    expect(selections).toBe(1);
  } finally {
    await f.close();
  }
}, 60000);
