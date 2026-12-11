import { stopHostPlugin } from './helpers/host-plugin.js';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  CapabilityPermissions,
  withCapabilityApprovalPolicy,
  SqliteCapabilityPermissionStorage
} from '@keeco/execution-plane';
import { fixture } from './helpers/application-permission-dependencies.js';

it('refuses a retired installation pin on declaration, delegation and approval, even with a registered operation', async () => {
  const f = await fixture();
  try {
    const retired = 'app.' + newEntityId();
    const oldOffer = { ...f.offer, capability: retired };
    const native = f.catalog.find((row) => row.id === f.capability)!;
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(f.db, f.store),
      () => [
        { ...native, id: retired, capability: retired },
        { ...native, id: 'retired.alias', capability: retired },
        native
      ]
    );
    expect(permissions.definition(native.id)?.registered).toBe(true);
    expect(permissions.definition(retired)).toBeUndefined();
    expect(permissions.definition('retired.alias')).toBeUndefined();
    expect(await permissions.offer(f.run, retired, {})).toBeNull();
    await expect(
      permissions.declareApplicationCall(f.reference, f.run, retired, {}, oldOffer)
    ).rejects.toThrow('retired_application_binding');
    expect(await permissions.allowsTaskDelegation(f.run, oldOffer)).toBe(false);
    const policy = withCapabilityApprovalPolicy(
      { waiver: async () => 'resource-authorized' },
      f.store,
      permissions
    );
    expect(
      await policy.waiver({
        runId: f.run.id,
        tenantId: f.run.tenantId,
        mode: 'full_access',
        capabilityId: retired,
        arguments: {}
      })
    ).toBe('authorization-denied');
  } finally {
    await f.close();
  }
});

it('authenticates a retained source selector before use and binds it to the original dependency paths', async () => {
  let selections = 0;
  let path = 'reports/input.csv';
  const f = await fixture(true, async () => {
    selections++;
    return {
      dependencies: [{ capability: 'workspace.files.read', arguments: { path } }],
      sourceDigest: createHash('sha256').update('retained-original-source').digest('hex'),
      withRead: async (task) => task()
    };
  });
  try {
    await f.grant('allow');
    await f.prepare();
    const origin = await f.dispatch();
    await f.ledger.recordReceipt(
      {
        runId: f.run.id,
        callId: origin.callId,
        attemptId: origin.attemptId,
        providerOrTool: f.capability,
        kind: 'tool',
        writerFence: f.ownership.writerFence
      },
      { outcome: 'succeeded', result: { value: { retainedRevision: 1 } } }
    );
    const evidence = (await f.store.readToolEvidence(f.run.id, origin.callId))!;
    const parent = {
      capability: f.capability,
      arguments: f.args,
      origin: { kind: 'recorded' as const, evidence }
    };
    await f.db.query('UPDATE test_dependency_source SET revision=2');
    const read = () =>
      f.permissions.withApplicationCallDependencies(f.run, parent, () =>
        f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
      );
    await expect(read()).resolves.toBeTruthy();
    expect(selections).toBe(1);
    const forged = {
      ...parent,
      origin: {
        kind: 'recorded' as const,
        evidence: { ...evidence, result: { encoding: 'stored-json' as const, content: '{}' } }
      }
    };
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, forged, async () => 'forged')
    ).rejects.toThrow();
    expect(selections).toBe(1);
    path = 'reports/other.csv';
    let consumed = false;
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, async () => {
        consumed = true;
      })
    ).rejects.toThrow();
    expect(consumed).toBe(false);
    path = f.leaf.path;
    await f.grant('deny');
    await expect(read()).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it.each(['executing', 'recorded'] as const)(
  'closes %s retained callback permission and SQL access before asynchronous parent tail checks',
  async (kind) => {
    const selected = async () => ({
      dependencies: [
        { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
      ],
      sourceDigest: 'retained-source',
      withRead: async <T>(task: () => Promise<T>) => task()
    });
    const f = await fixture(
      true,
      kind === 'recorded' ? selected : undefined,
      1,
      kind === 'executing' ? selected : undefined
    );
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const query = f.db.query.bind(f.db);
    try {
      await f.grant('allow');
      await f.prepare();
      const origin = await f.dispatch();
      if (kind === 'recorded')
        await f.ledger.recordReceipt(
          {
            runId: f.run.id,
            callId: origin.callId,
            attemptId: origin.attemptId,
            providerOrTool: f.capability,
            kind: 'tool',
            writerFence: f.ownership.writerFence
          },
          { outcome: 'succeeded', result: { value: { retainedRevision: 1 } } }
        );
      const parent = {
        capability: f.capability,
        arguments: f.args,
        origin:
          kind === 'executing'
            ? origin
            : {
                kind: 'recorded' as const,
                evidence: (await f.store.readToolEvidence(f.run.id, origin.callId))!
              }
      };
      let tail = false,
        paused = false;
      let reached!: () => void;
      const atTail = new Promise<void>((resolve) => {
        reached = resolve;
      });
      f.db.query = async (...args) => {
        if (tail && !paused && args[0].includes('SELECT * FROM agent_call_correlations')) {
          paused = true;
          reached();
          await released;
        }
        return query(...args);
      };
      let late!: Promise<{ permission: boolean; sql: boolean }>;
      const success = (task: () => Promise<unknown>) =>
        task().then(
          () => true,
          () => false
        );
      const consuming = f.permissions.withApplicationCallDependencies(f.run, parent, async () => {
        late = atTail.then(async () => ({
          permission: await success(() =>
            f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
          ),
          sql: await success(() => f.db.query('SELECT 1'))
        }));
        tail = true;
        return 'original result';
      });
      await atTail;
      const result = await late;
      release();
      expect(await consuming).toBe('original result');
      expect(result).toEqual({ permission: false, sql: false });
    } finally {
      release();
      f.db.query = query;
      await f.close();
    }
  },
  60000
);

it('holds the declared source generation through each actual read and refuses changes without widening the original call', async () => {
  const f = await fixture(true);
  try {
    await f.grant('allow');
    await f.prepare();
    const [declaration] = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
    expect(declaration).toMatchObject({
      capability: 'data.query',
      dependencySourceDigest: createHash('sha256').update('1').digest('hex'),
      dependencies: [{ capability: 'workspace.files.read' }]
    });
    const parent = { capability: f.capability, arguments: f.args, origin: await f.dispatch() };
    const read = () =>
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf);
    await expect(read()).rejects.toThrow();
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, read)
    ).resolves.toBeTruthy();
    let change!: () => void;
    const changed = new Promise<void>((resolve) => {
      change = resolve;
    }).then(() => f.db.query('UPDATE test_dependency_source SET revision=2'));
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, async () => {
        await read();
        change();
        await changed;
        // An unrelated async mutation must be visible to this original SQL fence.
        await f.db.query('SELECT revision FROM test_dependency_source');
      })
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, read)
    ).rejects.toThrow();
    await expect(f.prepare()).rejects.toThrow('application_call_declaration_conflict');
    expect(await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).toEqual([declaration]);
    await f.db.query('UPDATE test_dependency_source SET revision=1');
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, read)
    ).resolves.toBeTruthy();
    let revoke!: () => void;
    const revoked = new Promise<void>((resolve) => {
      revoke = resolve;
    }).then(() => f.grant('deny'));
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, async () => {
        await read();
        revoke();
        await revoked;
        await read();
      })
    ).rejects.toThrow();
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, read)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it('refuses a disabled dependency even when the parent run has full access', async () => {
  const f = await fixture();
  try {
    await f.grant('deny');
    await expect(f.prepare()).rejects.toThrow();
    expect(await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).toEqual([]);
  } finally {
    await f.close();
  }
}, 60000);

it('seals an exact dependency into the original parent declaration and rechecks current grants and installation', async () => {
  const f = await fixture();
  try {
    await f.grant('allow');
    await f.prepare();
    await f.prepare();
    const records = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      callId: f.reference.callId,
      capability: 'data.ingest',
      dependencies: [{ capability: 'workspace.files.read' }]
    });
    expect(
      (await f.db.query('SELECT * FROM agent_call_correlations WHERE run_id=?', [f.run.id])).rows
    ).toHaveLength(0);
    const origin = await f.dispatch();
    const parent = { capability: 'data.ingest', arguments: f.args, origin };
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).resolves.toBeTruthy();
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', {
        path: 'elsewhere.csv'
      })
    ).rejects.toThrow();
    await expect(
      f.permissions.assertApplicationDependency(
        f.run,
        { ...parent, origin: { ...origin, attemptId: newEntityId() } },
        'workspace.files.read',
        f.leaf
      )
    ).rejects.toThrow();
    const definition = f.catalog.find((d) => d.id === 'workspace.files.read')!;
    const original = definition.schema;
    definition.schema = {
      type: 'object',
      properties: { path: { type: 'string' }, changed: { type: 'boolean' } }
    };
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
    definition.schema = original;
    await f.grant('deny');
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
    await f.grant('allow');
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
    await f.ledger.releaseWriter(f.ownership);
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it('uses the successful original receipt and writer for historical consumption, including after writer takeover', async () => {
  const f = await fixture();
  try {
    await f.grant('allow');
    await f.prepare();
    const origin = await f.dispatch();
    const parent = { capability: 'data.ingest', arguments: f.args, origin };
    await f.ledger.recordReceipt(
      {
        runId: f.run.id,
        callId: origin.callId,
        attemptId: origin.attemptId,
        providerOrTool: 'data.ingest',
        kind: 'tool',
        writerFence: f.ownership.writerFence
      },
      { outcome: 'succeeded', result: { value: { sourceId: newEntityId(), rows: 1 } } }
    );
    const evidence = (await f.store.readToolEvidence(f.run.id, origin.callId))!;
    expect(evidence.callId).toBe(origin.callId);
    const recorded = { ...parent, origin: { kind: 'recorded' as const, evidence } };
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
    await expect(
      f.permissions.assertApplicationDependency(f.run, recorded, 'workspace.files.read', f.leaf)
    ).resolves.toBeTruthy();
    await expect(
      f.permissions.assertApplicationDependency(
        f.run,
        {
          ...recorded,
          origin: {
            kind: 'recorded',
            evidence: { ...evidence, result: { encoding: 'stored-json', content: '{}' } }
          }
        },
        'workspace.files.read',
        f.leaf
      )
    ).rejects.toThrow();
    await f.ledger.releaseWriter(f.ownership);
    const resumed = await f.ledger.claimWriter({
      ...f.ownership,
      createdAt: new Date().toISOString()
    });
    expect(resumed.claimed).toBe(true);
    const fresh = (await f.ledger.resolveRunForSession(f.ownership.runtimeSessionId))!;
    expect(fresh.writerFence).not.toBe(f.ownership.writerFence);
    await expect(
      f.permissions.assertApplicationDependency(f.run, recorded, 'workspace.files.read', f.leaf)
    ).resolves.toBeTruthy();
    await f.grant('deny');
    await expect(
      f.permissions.assertApplicationDependency(f.run, recorded, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it('rejects missing legacy dependencies, declaration changes, stale bindings and closed dependent installations', async () => {
  const f = await fixture();
  try {
    await f.grant('allow');
    await f.prepare();
    const [record] = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
    const { dependencies: _, ...legacy } = {
      ...record!,
      id: newEntityId(),
      callId: 'tool:legacy-ingest'
    };
    await f.db.query(
      'INSERT INTO capability_call_declarations(id,owner_id,run_id,call_id,generation,binding_digest,writer_digest,capability,executor_key,record_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [
        legacy.id,
        legacy.ownerId,
        legacy.runId,
        legacy.callId,
        legacy.generation,
        legacy.bindingDigest,
        legacy.writerDigest,
        legacy.capability,
        legacy.executorKey,
        JSON.stringify(legacy)
      ]
    );
    await expect(
      f.permissions.declareApplicationCall(
        { ...f.reference, callId: legacy.callId },
        f.run,
        'data.ingest',
        f.args,
        f.offer
      )
    ).rejects.toThrow('application_call_declaration_conflict');
    const legacyOrigin = await f.dispatch(legacy.callId);
    await expect(
      f.permissions.assertApplicationDependency(
        f.run,
        { capability: 'data.ingest', arguments: f.args, origin: legacyOrigin },
        'workspace.files.read',
        f.leaf
      )
    ).rejects.toThrow();
    await expect(
      f.db.query("UPDATE capability_call_declarations SET record_json='{}' WHERE id=?", [
        record!.id
      ])
    ).rejects.toThrow('application_declaration_immutable');
    await expect(
      f.permissions.declareApplicationCall(
        f.reference,
        f.run,
        'data.ingest',
        { projectPath: 'different.csv' },
        f.offer
      )
    ).rejects.toThrow('application_call_declaration_conflict');
    const origin = await f.dispatch();
    const parent = { capability: 'data.ingest', arguments: f.args, origin };
    for (const altered of [
      { ...origin, generation: origin.generation + 1 },
      { ...origin, bindingDigest: '0'.repeat(64) },
      { ...origin, callId: 'tool:missing' }
    ])
      await expect(
        f.permissions.assertApplicationDependency(
          f.run,
          { ...parent, origin: altered },
          'workspace.files.read',
          f.leaf
        )
      ).rejects.toThrow();
    await expect(
      f.permissions.assertApplicationDependency(
        f.run,
        { ...parent, arguments: { ...f.args, limit: 1 } },
        'workspace.files.read',
        f.leaf
      )
    ).rejects.toThrow();
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).resolves.toBeTruthy();
    await stopHostPlugin(f.host, 'sessions');
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it.each([1001, 2001])(
  'persists %i distinct path declarations sharing one installation without exceeding SQLite statement limits',
  async (count) => {
    const w = await fixture(true, undefined, count);
    try {
      await w.grant('allow');
      const definition = w.define('workspace.files.read');
      const dependencies = [];
      for (let index = 0; index < count; index++) {
        const args = { path: `reports/input-${index}.csv` };
        const offer = await w.permissions.offer(w.run, definition.id, args);
        if (!offer) throw new Error('dependency offer unavailable');
        dependencies.push({ definition, arguments: args, offer });
      }
      const result = await w.declarations.declare(
        w.reference,
        w.run,
        w.define(w.capability),
        w.args,
        w.offer,
        dependencies
      );
      const stored = (
        await w.db.query('SELECT record_json FROM capability_call_declarations WHERE id=?', [
          result.id
        ])
      ).rows[0]!;
      const record = JSON.parse(String(stored.record_json));
      expect(record.dependencies).toHaveLength(count);
      expect(
        new Set(record.dependencies.map((row: { argumentsDigest: string }) => row.argumentsDigest))
          .size
      ).toBe(count);
      expect(
        record.dependencies.every(
          (row: { scope: { installationId: string } }) =>
            row.scope.installationId === w.workspaceInstallation.installationId
        )
      ).toBe(true);
    } finally {
      await w.close();
    }
  },
  180000
);

it('authenticates the original in-flight writer before selecting retained execution sources', async () => {
  let selections = 0;
  let path = 'reports/input.csv';
  let selectedOrigin: unknown;
  const f = await fixture(true, undefined, 1, async (_run, _cap, _args, origin) => {
    selections++;
    selectedOrigin = origin;
    return {
      dependencies: [{ capability: 'workspace.files.read', arguments: { path } }],
      sourceDigest: createHash('sha256').update('owner-retained-executing-source').digest('hex'),
      withRead: (task) =>
        f.db.withReadConsumerGuard(() =>
          f.db.withCommitGuard(
            [
              {
                sql: 'SELECT 1 FROM test_dependency_source WHERE revision=2',
                expectRows: 1,
                beforeCommit: true
              }
            ],
            task
          )
        )
    };
  });
  try {
    await f.grant('allow');
    await f.prepare();
    const origin = await f.dispatch();
    const parent = { capability: f.capability, arguments: f.args, origin };
    await f.db.query('UPDATE test_dependency_source SET revision=2');
    for (const forged of [
      { ...parent, origin: { ...origin, callId: 'tool:other' } },
      { ...parent, origin: { ...origin, attemptId: newEntityId() } },
      { ...parent, origin: { ...origin, generation: origin.generation + 1 } },
      { ...parent, arguments: { question: 'different arguments' } }
    ])
      await expect(
        f.permissions.withApplicationCallDependencies(f.run, forged, async () => 'forged')
      ).rejects.toThrow();
    expect(selections).toBe(0);
    const read = () =>
      f.permissions.withApplicationCallDependencies(f.run, parent, () =>
        f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
      );
    await expect(read()).resolves.toBeTruthy();
    expect(selectedOrigin).toEqual(origin);
    expect(selections).toBe(1);
    path = 'reports/other.csv';
    let disclosed = false;
    await expect(
      f.permissions.withApplicationCallDependencies(f.run, parent, async () => {
        disclosed = true;
      })
    ).rejects.toThrow();
    expect(disclosed).toBe(false);
    path = f.leaf.path;
    await f.db.query('UPDATE test_dependency_source SET revision=3');
    await expect(read()).rejects.toThrow();
    await f.db.query('UPDATE test_dependency_source SET revision=2');
    await f.grant('deny');
    await expect(read()).rejects.toThrow();
    await f.grant('allow');
    await expect(read()).rejects.toThrow();
    expect(await f.store.readToolEvidence(f.run.id, origin.callId)).toBeNull();
    await f.ledger.recordReceipt(
      {
        runId: f.run.id,
        callId: origin.callId,
        attemptId: origin.attemptId,
        providerOrTool: f.capability,
        kind: 'tool',
        writerFence: f.ownership.writerFence
      },
      { outcome: 'succeeded', result: { value: { original: true } } }
    );
    expect(await f.store.readToolEvidence(f.run.id, origin.callId)).not.toBeNull();
    const before = selections;
    await expect(read()).rejects.toThrow();
    expect(selections).toBe(before);
  } finally {
    await f.close();
  }
});
