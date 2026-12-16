import { isolatedHostKey } from './helpers/isolated-host-key.js';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import { CapabilityPermissions, SqliteCapabilityPermissionStorage } from '@keeco/execution-plane';
import { openSqliteProjects } from '@keeco/session';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { openLocalMemory } from '../apps/api/src/local-memory.js';
import { registerCoreMemoryRoutes } from '../apps/api/src/core-memory.js';

it('excludes personal memory from shared/delegated work, rechecks live task authority on writes, and honors disable/forget after reopen', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-memory-boundary-'));
  const app = Fastify();
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    const config = configSchema.parse({
      personal: { dataRoot: root },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_memory_boundary'
      },
      logging: { level: 'silent' }
    });
    host = await startPersonalLocal(config, { admissionRuns: true, hostKey: isolatedHostKey() });
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const me = (
      await host.app.inject({
        url: '/api/v1/me',
        headers: { host: '127.0.0.1', cookie: `${config.identity.cookieName}=${boot.token}` }
      })
    ).json();
    const db = host.runtime.context.sqliteDatabase,
      sessions = host.runtime.context.personalLocalSessions.store;
    const actor = {
      tenantId: me.scope.tenantId as string,
      userId: me.scope.userId as string,
      ownerId: me.ownerId as string
    };
    const sessionId = newEntityId(),
      runId = newEntityId();
    await sessions.createSession({
      ...actor,
      sessionId,
      workspaceId: config.runtime.workspaceId,
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'private',
      now: new Date()
    });
    let live = true,
      shared = false;
    const permission = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(db, host.runs!.store)
    );
    const memory = await openLocalMemory({
      context: host.runtime.context,
      routes: (...args) => registerCoreMemoryRoutes(app, ...args),
      app,
      db,
      sessions,
      permissions: permission,
      projects: await openSqliteProjects(db),
      actor: async () => actor,
      runs: {
        getRun: async () =>
          ({
            id: runId,
            status: 'running',
            tenantId: actor.tenantId,
            workspaceId: config.runtime.workspaceId,
            input: {
              principal: {
                subject: { kind: 'user', id: actor.userId },
                source: 'http-session',
                delegatedBy: null
              },
              sessionContext: { sessionId }
            }
          }) as unknown as RunRecord,
        revalidateSessionRun: async () =>
          live
            ? { ok: true }
            : {
                ok: false,
                reason: 'session_authorization_revoked',
                message: 'Revoked in isolated fixture'
              }
      }
    });
    const source = { user: { id: actor.userId, tenantId: actor.tenantId } };
    const scope = { kind: 'personal' as const, id: actor.ownerId };
    await memory.core.saveDocument(source, {
      scope,
      commandId: 'first',
      memory: { text: 'OWNER-PRIVATE' },
      enabled: true,
      private: true
    });
    const request = { ...actor, sessionId, runId };
    expect((await memory.provider.readMaterials(request)).materials[0]?.text).toBe('OWNER-PRIVATE');
    const preference = 'KeeBot · 试点复盘 · 引导思考\n\n只问一个问题。';
    await memory.core.writePersonalEntry(source, {
      commandId: 'add-preference',
      change: { operation: 'create', kind: 'preference', text: preference }
    });
    expect((await memory.provider.readMaterials(request)).materials).toContainEqual(
      expect.objectContaining({ visibility: 'private', text: preference })
    );
    expect(await memory.provider.readDocument(request, 'personal')).toMatchObject({
      text: 'OWNER-PRIVATE',
      revision: 1
    });
    await expect(
      memory.provider.readDocument({ ...request, delegated: true }, 'personal')
    ).rejects.toMatchObject({ code: 'memory_denied' });
    await expect(memory.provider.readDocument(request, 'project')).rejects.toMatchObject({
      code: 'memory_denied'
    });
    await expect(
      memory.provider.command(
        request,
        { scope: 'personal', text: 'STALE', expectedRevision: 0, forget: false },
        'stale-revision'
      )
    ).rejects.toMatchObject({ code: 'memory_conflict' });

    expect(
      (await memory.provider.readMaterials({ ...request, delegated: true })).materials
    ).toEqual([]);
    await sessions.addMembership({
      tenantId: actor.tenantId,
      sessionId,
      principalType: 'human',
      principalId: newEntityId(),
      role: 'viewer',
      historyGrant: true,
      now: new Date()
    });
    shared = true;
    await expect(memory.provider.readDocument(request, 'personal')).rejects.toMatchObject({
      code: 'memory_denied'
    });

    expect((await memory.provider.readMaterials(request)).materials).toEqual([]);
    expect((await memory.provider.writePolicy(request)).scopes).toEqual([]);
    await expect(
      memory.provider.command(
        request,
        { scope: 'personal', text: 'LEAK', forget: false },
        'shared-write'
      )
    ).rejects.toMatchObject({ code: 'memory_denied' });
    expect((await memory.core.document(source, scope)).memory.text).toBe('OWNER-PRIVATE');
    live = false;
    await expect(memory.provider.readMaterials(request)).rejects.toMatchObject({
      code: 'memory_denied'
    });
    await expect(
      memory.provider.command(
        request,
        { scope: 'personal', text: 'STALE', forget: false },
        'stale-write'
      )
    ).rejects.toMatchObject({ code: 'memory_denied' });
    live = true;
    await memory.core.saveDocument(source, {
      scope,
      commandId: 'disable',
      memory: { text: 'OWNER-PRIVATE' },
      enabled: false,
      private: true
    });
    expect((await memory.core.document(source, scope)).enabled).toBe(false);
    await memory.core.forget(source, { scope, commandId: 'forget' });
    expect(
      (await memory.core.history(source, scope)).every((v) => !v.memory.text && v.erased)
    ).toBe(true);
    expect(shared).toBe(true);
  } finally {
    try {
      await app.close();
    } finally {
      try {
        await host?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }
});
