import { Context } from '@keeco/cordis';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { openSqliteStandardPluginStore, StandardPluginService } from '@keeco/plugin-platform';
import { SqliteDatabase } from '@keeco/storage/local';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SessionCommandPlugins } from '../apps/api/src/session-command-plugins.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';

it('uses unified management, preserves disabled state across restart and fences execution and actors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-command-management-'));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
  const actor = { tenantId: newEntityId(), subjectId: newEntityId(), subjectKind: 'user' as const };
  const sibling = { ...actor, subjectId: newEntityId() };
  let allowed = true;
  let commandRoot = new Context();
  let commands = new SessionCommandPlugins(commandRoot);
  const store = await openSqliteStandardPluginStore(db, async (tenantId) => ({
    kind: 'enterprise',
    id: tenantId
  }));
  const createService = () => {
    const service = new StandardPluginService(store, {
      artifacts,
      authority: {
        authorize: async (candidate) =>
          allowed &&
          [actor.subjectId, sibling.subjectId].includes(candidate.subjectId) &&
          candidate.tenantId === actor.tenantId
      },
      owners: { 'session-command': commands }
    });
    commands.setService(service);
    return service;
  };
  let service = createService();
  const app = Fastify();
  registerStandardPluginRoutes(app, { service, resolveActor: () => (allowed ? actor : null) });
  const compact = vi.fn(async () => ({ status: 'compacted' }));
  const input = {
    tenantId: actor.tenantId,
    userId: actor.subjectId,
    sessionId: newEntityId(),
    modelId: 'selected',
    signal: new AbortController().signal
  };
  try {
    const initial = await commands.list(actor);
    expect(initial).toHaveLength(5);
    expect(initial.every((command) => command.icon?.startsWith('data:image/svg+xml;base64,'))).toBe(
      true
    );
    expect(await commands.enabled(actor, '/unknown')).toHaveLength(0);
    expect(await service.listInstallations(actor)).toHaveLength(0);
    await expect(commands.execute('unknown', input, { compact })).rejects.toThrow(
      'session_command_unavailable'
    );
    expect(await service.listInstallations(actor)).toHaveLength(0);
    await expect(commands.execute('compact', input, { compact })).resolves.toEqual({
      status: 'compacted'
    });
    const rows = (await app.inject('/api/v1/standard-plugins/installations')).json();
    expect(rows).toHaveLength(1);
    const row = rows.find(
      (r: { revision: { packageKey: string } }) => r.revision.packageKey === 'keeco-command-compact'
    );
    expect((await commands.list(actor)).find((c) => c.id === 'compact')?.icon).toContain(
      '/api/v1/standard-plugins/packages/' + row.revision.packageId + '/icons/'
    );
    const url = `/api/v1/standard-plugins/installations/${row.installation.id}`;
    const disable = await app.inject({
      method: 'POST',
      url: `${url}/disable`,
      payload: { expectedControlVersion: row.installation.controlVersion }
    });
    expect(disable.statusCode, disable.body).toBe(200);
    expect((await commands.list(actor)).map((c) => c.id)).not.toContain('compact');
    await expect(commands.execute('compact', input, { compact })).rejects.toThrow(
      'session_command_unavailable'
    );
    expect(await commands.enabled(actor, '/compact')).toEqual([]);
    expect(compact).toHaveBeenCalledTimes(1);
    const stale = await app.inject({
      method: 'POST',
      url: `${url}/enable`,
      payload: { expectedControlVersion: row.installation.controlVersion }
    });
    expect(stale.statusCode).toBe(409);
    await commandRoot.fiber.dispose();
    // PostgreSQL JSONB may reorder keys; ownership compares values, not serialized key order.
    await store.transactStandard(actor.tenantId, (state) => {
      for (const revision of state.revisions)
        revision.components = revision.components.map((component) => ({
          descriptor: component.descriptor,
          assetPaths: component.assetPaths,
          name: component.name,
          kind: component.kind,
          id: component.id
        }));
    });
    commandRoot = new Context();
    commands = new SessionCommandPlugins(commandRoot);
    service = createService();
    expect((await commands.list(actor)).map((c) => c.id)).not.toContain('compact');
    const disabled = await service.inspect(actor, row.installation.id);
    await service.enable(actor, row.installation.id, disabled.installation.controlVersion);
    expect((await commands.list(actor)).map((c) => c.id)).toContain('compact');
    expect(await service.listInstallations(actor)).toHaveLength(1);
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const siblingInput = { ...input, userId: sibling.subjectId, sessionId: newEntityId() };
    await expect(
      commands.execute('compact', siblingInput, { compact: async () => 'sibling' })
    ).resolves.toBe('sibling');
    const running = commands.execute('compact', input, {
      compact: async (invocation) => {
        markStarted();
        return new Promise((resolve) =>
          invocation.signal.addEventListener('abort', () => resolve({ status: 'canceled' }), {
            once: true
          })
        );
      }
    });
    await started;
    const active = await service.inspect(actor, row.installation.id);
    await service.disable(actor, row.installation.id, active.installation.controlVersion);
    await expect(running).resolves.toEqual({ status: 'canceled' });
    await expect(commands.execute('compact', input, { compact })).rejects.toThrow(
      'session_command_unavailable'
    );
    await expect(
      commands.execute('compact', siblingInput, { compact: async () => 'still active' })
    ).resolves.toBe('still active');
    allowed = false;
    await expect(commands.execute('compact', input, { compact })).rejects.toThrow();
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `${url}/disable`,
          payload: { expectedControlVersion: 4 }
        })
      ).statusCode
    ).toBe(401);
    await expect(commands.list({ ...actor, subjectId: newEntityId() })).rejects.toThrow();
  } finally {
    await app.close();
    await commandRoot.fiber.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
