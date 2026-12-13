import { expect, it } from 'vitest';
import { buildExecutionBinding } from '@keeco/agent-runtime';
import { historicalFixture } from './helpers/application-permission-dependencies.js';

it('does not treat a successful historical receipt as a missing original declaration', async () => {
  let selections = 0;
  const f = await historicalFixture(async () => {
    selections++;
    return null;
  }, false);
  try {
    const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
      await f.permissions.withApplicationCallDependencies(
        f.accessRun,
        f.parent(entries[0]!, scope!),
        async () => 'unapproved'
      );
      return [true];
    });
    await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
      'application_dependency_declaration_required'
    );
    expect(selections).toBe(0);
    expect(await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).toEqual([]);
  } finally {
    await f.close();
  }
}, 60000);

it.each(['permission', 'run'] as const)(
  'refuses current %s revocation while the historical selector awaits',
  async (change) => {
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let consumed = false;
    const f = await historicalFixture(async () => {
      entered();
      await wait;
      return {
        dependencies: [
          { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
        ],
        sourceDigest: 'original historical source',
        withRead: async (task) => task()
      };
    });
    let pending: Promise<unknown> | undefined;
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
      pending = reader.read(f.accessRun, f.source.reference, f.source.digest).then(
        () => 'unexpected success',
        (error: unknown) => error
      );
      await ready;
      if (change === 'permission') await f.grant('deny');
      else await f.store.cancelRun(f.accessRun.id, new Date());
      release();
      expect(await pending).toBeInstanceOf(Error);
      expect(consumed).toBe(false);
    } finally {
      release();
      await pending;
      await f.close();
    }
  },
  60000
);

it.each(['binding', 'receipt'] as const)(
  'rechecks original %s after historical resource consumption',
  async (change) => {
    const f = await historicalFixture(async () => ({
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: 'original historical source',
      withRead: async (task) => task()
    }));
    let changed = false;
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        await f.permissions.withApplicationCallDependencies(
          f.accessRun,
          f.parent(entries[0]!, scope!),
          async () => {
            if (change === 'binding') {
              const binding = buildExecutionBinding({
                ...f.run.binding!,
                budget: { ...f.run.binding!.budget, maxCalls: 12 }
              });
              await f.db.query('UPDATE agent_runs SET binding=? WHERE id=?', [
                JSON.stringify(binding),
                f.run.id
              ]);
            } else
              await f.db.query(
                "UPDATE agent_call_correlations SET receipt=json_set(receipt,'$.result.value.originalRevision',2) WHERE run_id=? AND call_id=?",
                [f.run.id, f.evidence.callId]
              );
            changed = true;
            return 'must not disclose';
          }
        );
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
        'application_dependency_declaration_required'
      );
      expect(changed).toBe(true);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['none', 'origin', 'capability', 'arguments'] as const)(
  'rechecks current dependency permission before disclosing a consumed historical result, parent changed=%s',
  async (changeParent) => {
    const f = await historicalFixture(async () => ({
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: 'original historical source',
      withRead: async (task) => task()
    }));
    let consumed = false;
    try {
      const reader = f.readerFor(async (_run, entries, _signal, _ancestry, scope) => {
        const parent = f.parent(entries[0]!, scope!);
        await f.permissions.withApplicationCallDependencies(f.accessRun, parent, async () => {
          consumed = true;
          await f.grant('deny');
          if (changeParent === 'origin') parent.origin = { kind: 'recorded', evidence: f.evidence };
          if (changeParent === 'capability') parent.capability = 'data.sources';
          if (changeParent === 'arguments') parent.arguments = {};
          return 'must not disclose';
        });
        return [true];
      });
      await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow(
        'application_dependency_declaration_required'
      );
      expect(consumed).toBe(true);
    } finally {
      await f.close();
    }
  },
  60000
);
