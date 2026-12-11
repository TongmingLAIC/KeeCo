import {
  hostPluginBinding,
  hostPluginAuthority,
  hostPluginScope,
  restartHostPlugin,
  stopHostPlugin
} from './helpers/host-plugin.js';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { fixture, historicalFixture } from './helpers/application-permission-dependencies.js';
import { sqliteEngine } from '@keeco/storage';

it('retains original historical declarations after real builtin re-preparation without rewriting their scope', async () => {
  const f = await historicalFixture(async () => ({
    dependencies: [
      { capability: 'workspace.files.read', arguments: { path: 'reports/input.csv' } }
    ],
    sourceDigest: 'original-history-selection',
    withRead: async (task) => task()
  }));
  try {
    const before = await f.declarations.list(f.owner.ownerId, 'builtin:assistant');
    const initial = await hostPluginBinding(f.host, 'sessions');
    const after = await restartHostPlugin(f.host, 'sessions');
    expect(after.resourceId).not.toBe(initial.resourceId);
    expect(after.controlVersion).toBe(initial.controlVersion + 2);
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
    expect(await f.declarations.list(f.owner.ownerId, 'builtin:assistant')).toEqual(before);
    const original = before[0]!.scope;
    for (const changed of [
      { ...original, ownerId: newEntityId() },
      { ...original, installationId: newEntityId() },
      { ...original, revisionId: newEntityId() },
      { ...original, versionId: newEntityId() },
      { ...original, controlRevision: original.controlRevision + 1 }
    ])
      expect(
        await hostPluginScope(f.host, 'data', 'data').current(
          f.owner.ownerId,
          f.capability,
          changed
        )
      ).toBeNull();
    await f.grant('deny');
    await expect(reader.read(f.accessRun, f.source.reference, f.source.digest)).rejects.toThrow();
    expect(consumed).toBe(1);
  } finally {
    await f.close();
  }
}, 60000);

it('does not reuse a prior declaration for an in-flight call after builtin re-preparation', async () => {
  const f = await fixture();
  try {
    await f.grant('allow');
    await f.prepare();
    const parent = { capability: f.capability, arguments: f.args, origin: await f.dispatch() };
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).resolves.toBeTruthy();
    const initial = await hostPluginBinding(f.host, 'sessions');
    expect((await restartHostPlugin(f.host, 'sessions')).resourceId).not.toBe(initial.resourceId);
    await expect(
      f.permissions.assertApplicationDependency(f.run, parent, 'workspace.files.read', f.leaf)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
}, 60000);

it.each(['disable', 'trust', 'host-race', 'control-race'] as const)(
  'refuses retained project scope after %s',
  async (change) => {
    const f = await fixture();
    let changed = false;
    let restoreRead = () => {};
    try {
      const authority = hostPluginAuthority(f.host, 'projects');
      const actor = {
        tenantId: f.owner.tenantId,
        subjectId: f.owner.userId,
        subjectKind: 'user' as const
      };
      const initial = await hostPluginBinding(f.host, 'projects');
      const current = await restartHostPlugin(f.host, 'projects');
      expect(await authority.resolveHistorical(actor, initial)).toEqual(current);
      if (change === 'disable') await stopHostPlugin(f.host, 'projects');
      if (change === 'trust')
        await f.host.pluginPlatform!.service.setCodeApproval(
          actor,
          current.packageId,
          current.packageDigest,
          false
        );
      if (change === 'host-race' || change === 'control-race') {
        const service = f.host.pluginPlatform!.service;
        const store = f.host.pluginPlatform!.store;
        const original = store.resolveUserComponent.bind(store);
        const read = vi.spyOn(store, 'resolveUserComponent').mockImplementation(async (...args) => {
          const binding = await original(...args);
          if (!changed) {
            changed = true;
            if (change === 'host-race')
              await f.host.runtime.composition.setEnabled('keeco-projects', false);
            else await service.disable(actor, current.installationId, current.controlVersion);
          }
          return binding;
        });
        restoreRead = () => read.mockRestore();
      }
      await expect(authority.resolveHistorical(actor, initial)).rejects.toThrow();
      if (change === 'host-race' || change === 'control-race') expect(changed).toBe(true);
    } finally {
      restoreRead();
      await f.close();
    }
  },
  60000
);

it('ignores old operation settings when preparing an enabled package', async () => {
  const f = await fixture();
  try {
    const key = f.permissions.applicationPolicyKey(f.capability)!;
    await f.db.query(
      "INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,updated_at) VALUES (?,?,?,0,1,'deny',?)",
      [f.owner.ownerId, key, f.capability, new Date().toISOString()]
    );
    const offer = await f.permissions.offer(f.run, f.capability, f.args);
    expect(offer).toMatchObject({ providerEnabled: true, canRemember: false, canAllowTask: false });
    await f.prepare();
    expect(await new SqlRunToolApprovalPort(sqliteEngine(f.db)).listApprovals(f.run.id)).toEqual(
      []
    );
  } finally {
    await f.close();
  }
}, 60000);
