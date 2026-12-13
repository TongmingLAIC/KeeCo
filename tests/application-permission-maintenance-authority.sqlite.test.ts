import { hostPluginBinding, restartHostPlugin } from './helpers/host-plugin.js';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SessionEvidenceReader } from '@keeco/execution-plane';
import {
  historicalFixture,
  maintenanceFixture
} from './helpers/application-permission-dependencies.js';

it('maintenance refuses missing original declaration authority without borrowing the completed Run', async () => {
  const f = await historicalFixture(undefined, true, 'static-file');
  let consumed = false;
  try {
    await f.rootPermission('data', [f.capability], true);
    const request = {
      purpose: 'session-compaction' as const,
      principal: f.run.input.principal!,
      sessionId: f.run.input.sessionContext!.sessionId,
      audience: 'members' as const,
      snapshotDigest: 'original',
      sections: f.accessRun.input.sessionContext!.sections
    };
    const reader = new SessionEvidenceReader({
      store: f.sessions.store,
      messages: f.messages,
      authorizeSources: async () => [],
      authorizeMaintenanceSources: async (current, entries, _signal, sourceScope) => {
        await f.permissions.withApplicationMaintenanceDependencies(
          current,
          {
            capability: f.capability,
            arguments: f.args,
            evidence: f.evidence,
            source: entries[0]!,
            sourceScope: sourceScope!
          },
          async () => {
            consumed = true;
          }
        );
        return [true];
      }
    });
    await expect(reader.validateMaintenance(request)).rejects.toThrow(
      'application_maintenance_declaration_required'
    );
    expect(consumed).toBe(false);
    expect((await f.store.getRun(f.run.id))!.status).toBe('succeeded');
  } finally {
    await f.close();
  }
}, 60000);

it.each([false, true])(
  'maintenance consumes an original static declaration with current explicit grants and no access Run (reprepared=%s)',
  async (reprepared) => {
    let selected = 0,
      consumed = 0;
    const f = await historicalFixture(
      undefined,
      true,
      'static-file',
      undefined,
      false,
      async (request, sourceRun) => {
        expect(request.purpose).toBe('session-compaction');
        expect(sourceRun.status).toBe('succeeded');
        selected++;
        return {
          declarationBasis: 'static',
          dependencies: [
            { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
          ],
          sourceDigest: 'original-static',
          withRead: async (task) => task()
        };
      }
    );
    try {
      await f.rootPermission('data', [f.capability], true);
      if (reprepared) {
        const initial = await hostPluginBinding(f.host, 'sessions');
        expect((await restartHostPlugin(f.host, 'sessions')).resourceId).not.toBe(
          initial.resourceId
        );
      }
      const request = {
        purpose: 'session-compaction' as const,
        principal: f.run.input.principal!,
        sessionId: f.run.sessionId!,
        audience: 'members' as const,
        snapshotDigest: 'original',
        sections: f.accessRun.input.sessionContext!.sections
      };
      const reader = new SessionEvidenceReader({
        store: f.sessions.store,
        messages: f.messages,
        authorizeSources: async () => [],
        authorizeMaintenanceSources: async (current, entries, _signal, sourceScope) => {
          await f.permissions.withApplicationMaintenanceDependencies(
            current,
            {
              capability: f.capability,
              arguments: f.args,
              evidence: f.evidence,
              source: entries[0]!,
              sourceScope: sourceScope!
            },
            async () => {
              consumed++;
            }
          );
          return [true];
        }
      });
      await reader.validateMaintenance(request);
      expect(selected).toBe(1);
      expect(consumed).toBe(1);
      expect((await f.store.getRun(f.run.id))!.binding).toEqual(f.run.binding);
      await f.grant('deny');
      await expect(reader.validateMaintenance(request)).rejects.toThrow();
      expect(consumed).toBe(1);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['scope', 'arguments', 'receipt', 'source-owner', 'source-binding'] as const)(
  'maintenance refuses changed original %s before selection',
  async (change) => {
    let selected = 0,
      consumed = false;
    const f = await maintenanceFixture(async () => {
      selected++;
      return null;
    });
    try {
      await expect(
        f.validate(async (request, parent) => {
          if (change === 'scope') parent.sourceScope = { ...parent.sourceScope };
          if (change === 'arguments') parent.arguments = { question: 'different' };
          if (change === 'receipt')
            parent.evidence = { ...parent.evidence, callId: 'tool:different' };
          if (change === 'source-owner')
            await f.db.query(
              "UPDATE agent_runs SET input=json_set(input,'$.principal.subject.id',?) WHERE id=?",
              [newEntityId(), f.run.id]
            );
          if (change === 'source-binding')
            await f.db.query(
              "UPDATE agent_runs SET binding=json_set(binding,'$.compilerVersion','changed') WHERE id=?",
              [f.run.id]
            );
          await f.permissions.withApplicationMaintenanceDependencies(request, parent, async () => {
            consumed = true;
          });
        })
      ).rejects.toThrow();
      expect(selected).toBe(0);
      expect(consumed).toBe(false);
    } finally {
      await f.close();
    }
  },
  60000
);

it.each(['null', 'broader', 'static', 'missing-declaration'] as const)(
  'maintenance refuses %s original dependency selection',
  async (mode) => {
    let selected = 0,
      consumed = false;
    const f = await maintenanceFixture(async () => {
      selected++;
      if (mode === 'null') return null;
      return {
        ...(mode === 'static' ? { declarationBasis: 'static' as const } : {}),
        dependencies: [
          {
            capability: 'workspace.files.read',
            arguments: { path: mode === 'broader' ? 'reports/undeclared.csv' : 'reports/input.csv' }
          }
        ],
        sourceDigest: 'retained',
        withRead: async (task) => task()
      };
    }, mode !== 'missing-declaration');
    try {
      await expect(
        f.validate((request, parent) =>
          f.permissions.withApplicationMaintenanceDependencies(request, parent, async () => {
            consumed = true;
          })
        )
      ).rejects.toThrow();
      expect(consumed).toBe(false);
      expect(selected).toBe(mode === 'missing-declaration' ? 0 : 1);
    } finally {
      await f.close();
    }
  },
  60000
);

it('maintenance rejects dependency revocation at the final consumption boundary', async () => {
  const f = await maintenanceFixture();
  try {
    await expect(
      f.validate((request, parent) =>
        f.permissions.withApplicationMaintenanceDependencies(request, parent, async () => {
          await f.grant('deny');
        })
      )
    ).rejects.toThrow('application_maintenance_declaration_required');
    await f.grant('allow');
    await f.validate((request, parent) =>
      f.permissions.withApplicationMaintenanceDependencies(request, parent, async () => {})
    );
  } finally {
    await f.close();
  }
}, 60000);

it('maintenance closes dependency permission and SQL before asynchronous selector tail checks', async () => {
  let release!: () => void, entered!: () => void;
  const tail = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await maintenanceFixture(async () => ({
    dependencies: [
      { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
    ],
    sourceDigest: 'retained',
    withRead: async (task) => {
      const value = await task();
      entered();
      await wait;
      return value;
    }
  }));
  let permission!: Promise<unknown>, write!: Promise<unknown>;
  try {
    await f.db.query('CREATE TABLE maintenance_detached(value TEXT)');
    const operation = f.validate((request, parent) =>
      f.permissions.withApplicationMaintenanceDependencies(request, parent, async () => {
        permission = tail
          .then(() =>
            f.permissions.assertApplicationMaintenanceDependency(
              request,
              parent,
              'workspace.files.read',
              { path: 'reports/input.csv' }
            )
          )
          .then(
            () => 'escaped',
            (error) => String(error)
          );
        write = tail
          .then(() => f.db.query("INSERT INTO maintenance_detached VALUES ('escaped')"))
          .then(
            () => 'escaped',
            (error) => String(error)
          );
      })
    );
    await tail;
    expect(await permission).not.toBe('escaped');
    expect(await write).not.toBe('escaped');
    release();
    await operation;
    expect((await f.db.query('SELECT * FROM maintenance_detached')).rows).toEqual([]);
  } finally {
    release?.();
    await f.close();
  }
}, 60000);
