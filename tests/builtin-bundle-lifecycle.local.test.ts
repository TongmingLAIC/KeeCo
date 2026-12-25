import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { hostPluginAuthority, hostPluginBinding } from './helpers/host-plugin.js';
import { localPluginComponents } from '../apps/api/src/local-plugin-components.js';
import type { BoundTool, ExecutionPrincipal } from '@keeco/agent-runtime';

it('owns builtin services through Bundle installations, fences stopped bindings and retries failed release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-builtin-lifecycle-'));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'builtin_lifecycle'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      userTerminalHome: join(root, 'home'),
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {},
        systemRecordActions: async () => ['events.list', 'contacts.list', 'reminders.list'],
        systemRecords: async () => ({ status: 'records', records: [] })
      }
    }
  );
  try {
    const owner = (await host.owners.current())!;
    const actor = {
      tenantId: owner.tenantId,
      subjectId: owner.userId,
      subjectKind: 'user' as const
    };
    const platform = host.pluginPlatform!;
    for (const domain of [
      'calendar',
      'desktop-reminders',
      'whiteboard',
      'meeting',
      'sessions',
      'projects',
      'desktop-contacts'
    ]) {
      const authority = hostPluginAuthority(host, domain);
      const original = await hostPluginBinding(host, domain);
      expect(
        await platform.store.resolveUserComponent(
          actor.tenantId,
          newEntityId(),
          original.packageKey,
          'host'
        )
      ).toBeNull();
      const snapshot = await platform.service.inspect(actor, original.installationId);
      expect(snapshot.installation.owner).toEqual({ kind: 'local-owner', id: owner.ownerId });
      expect(snapshot.installation.observedState).toBe('active');
      const stopped = await platform.service.disable(
        actor,
        original.installationId,
        original.controlVersion
      );
      expect(stopped.observedState).toBe('installed_disabled');
      expect(await authority.resolve(actor)).toBeNull();
      await expect(authority.assert(actor, original)).rejects.toThrow();
      const enabled = await platform.service.enable(
        actor,
        original.installationId,
        stopped.controlVersion
      );
      expect(enabled.observedState).toBe('active');
      const replacement = await hostPluginBinding(host, domain);
      expect(replacement.installationId).toBe(original.installationId);
      expect(replacement.controlVersion).toBeGreaterThan(original.controlVersion);
      await authority.assert(actor, replacement);
      await expect(authority.assert(actor, original)).rejects.toThrow();
    }
    const original = await hostPluginBinding(host, 'desktop-reminders');
    const authority = hostPluginAuthority(host, 'desktop-reminders');
    const installed = await platform.service.inspect(actor, original.installationId);
    const asset = installed.revision.assets.find((row) =>
      installed.revision.components.find((row) => row.id === 'host')!.assetPaths.includes(row.path)
    )!;
    const database = host.runtime.context.sqliteDatabase;
    await database.query("UPDATE artifacts SET status='deleted' WHERE tenant_id=? AND id=?", [
      actor.tenantId,
      asset.artifactId
    ]);
    try {
      await expect(authority.resolve(actor)).rejects.toMatchObject({ code: 'asset_unavailable' });
    } finally {
      await database.query("UPDATE artifacts SET status='available' WHERE tenant_id=? AND id=?", [
        actor.tenantId,
        asset.artifactId
      ]);
    }
    expect(await authority.resolve(actor)).toEqual(original);
    const components = localPluginComponents({
      owner: () => host.owners.current(),
      authority: () => authority
    });
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'trusted-local',
      delegatedBy: null,
      localOwnerAuthentication: {
        kind: 'local-owner',
        ownerId: owner.ownerId,
        deviceId: owner.deviceId,
        proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
      }
    };
    const tools: BoundTool[] = Array.from({ length: 32 }, () => ({
      capability: 'os.reminders.list',
      capabilityVersion: '1',
      plugin: null,
      operations: [],
      component: original
    }));
    const guarded = vi.spyOn(authority, 'withCommit');
    try {
      expect(await components.withCommitGuard(principal, tools, async () => 'completed')).toBe(
        'completed'
      );
      expect(guarded).toHaveBeenCalledOnce();
      const action = vi.fn(async () => undefined);
      await expect(
        components.withCommitGuard(
          principal,
          [tools[0]!, { ...tools[0]!, component: { ...original, resourceId: newEntityId() } }],
          action
        )
      ).rejects.toThrow();
      expect(action).not.toHaveBeenCalled();
    } finally {
      guarded.mockRestore();
    }
    const release = vi
      .spyOn(platform.hostBundles!, 'release')
      .mockRejectedValueOnce(new Error('isolated release failure'));
    try {
      await expect(
        platform.service.disable(actor, original.installationId, original.controlVersion)
      ).rejects.toMatchObject({ code: 'release_failed' });
    } finally {
      release.mockRestore();
    }
    const failed = await platform.service.inspect(actor, original.installationId);
    expect(failed.control.phase).toBe('release_failed');
    expect(await hostPluginAuthority(host, 'desktop-reminders').resolve(actor)).toBeNull();
    const recovered = await platform.service.recover(
      actor,
      original.installationId,
      failed.installation.controlVersion
    );
    expect(recovered.observedState).toBe('installed_disabled');
    expect(
      (await platform.service.enable(actor, original.installationId, recovered.controlVersion))
        .observedState
    ).toBe('active');
    await hostPluginBinding(host, 'desktop-reminders');
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
