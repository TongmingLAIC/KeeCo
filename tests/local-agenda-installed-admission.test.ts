import { hostPluginAuthority, hostPluginBinding } from './helpers/host-plugin.js';
// Original local AppStore host and SQLite; source/identity callbacks exercise
// the root authorization contract, not a real platform or model invocation.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { type AgendaInvocation } from '@keeco/plugins/agenda';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { localAgendaAuthority } from '../apps/api/src/local-agenda-authority.js';
import { openSqliteAgendaStore } from './helpers/local-stores.js';

it('admits only an explicitly bound installed sync and retains policy, invocation and final source guards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agenda-installed-admission-'));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_installed_agenda'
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
        state: async () => 'available' as const,
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  try {
    const db = host.runtime.context.sqliteDatabase;
    const owner = (await host.owners.current())!;
    const store = await openSqliteAgendaStore(db);
    const sourceId = newEntityId(),
      legacyId = newEntityId();
    await store.saveSource(owner.ownerId, {
      id: legacyId,
      provider: 'feishu',
      label: 'Retained source',
      enabled: true,
      connection: 'manual',
      createdAt: new Date().toISOString()
    });
    await db.query('CREATE TABLE isolated_source_authority (id TEXT PRIMARY KEY, enabled INTEGER)');
    await db.query('INSERT INTO isolated_source_authority VALUES(?,1)', [sourceId]);
    await db.query('CREATE TABLE isolated_sync_effects (value TEXT)');
    const principal = {
      kind: 'local-owner' as const,
      ownerId: owner.ownerId,
      deviceId: owner.deviceId,
      scope: { tenantId: owner.tenantId, userId: owner.userId },
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    };
    let permission = true,
      revokeBeforeConsume = false,
      sourceChecks = 0,
      agentChecks = 0;
    const seen: string[] = [];
    let current: AgendaInvocation = { kind: 'human', principal };
    const options: Parameters<typeof localAgendaAuthority>[0] = {
      database: db,
      store,
      plugin: () => hostPluginAuthority(host, 'agenda'),
      owner: () => host.owners.current(),
      authorization: {
        authorize: async (request) => {
          expect(request.principal).toBe(current.principal);
          return {
            effect: 'allow',
            decisionId: newEntityId(),
            policyVersion: 'isolated',
            expiresAt: null,
            obligations: []
          };
        }
      },
      policy: async (id, capability, task) => {
        expect(id).toBe(owner.ownerId);
        seen.push(capability);
        if (!permission) throw Object.assign(new Error('read_revoked'), { statusCode: 403 });
        return task();
      },
      withInstalledSource: async (invocation, id, selected, task) => {
        sourceChecks++;
        expect(invocation).toBe(current);
        expect(id).toBe(owner.ownerId);
        if (selected !== sourceId)
          throw Object.assign(new Error('source_unbound'), { statusCode: 403 });
        if (revokeBeforeConsume)
          await db.query('UPDATE isolated_source_authority SET enabled=0 WHERE id=?', [sourceId]);
        return db.withCommitGuard(
          [
            {
              sql: 'SELECT id FROM isolated_source_authority WHERE id=? AND enabled=1',
              params: [sourceId],
              expectRows: 1
            }
          ],
          task
        );
      }
    };
    const authority = await localAgendaAuthority(options);
    const action = async () => {
      await db.query('INSERT INTO isolated_sync_effects VALUES(?)', [current.kind]);
      return 'synced';
    };
    for (const kind of ['human', 'agent', 'background'] as const) {
      current =
        kind === 'agent'
          ? {
              kind,
              principal: {
                kind: 'agent-run',
                runId: newEntityId(),
                delegationId: newEntityId(),
                initiator: principal,
                scope: principal.scope
              },
              context: { pluginComponent: await hostPluginBinding(host, 'agenda') },
              withCommitGuard: async (task) => {
                agentChecks++;
                return task();
              }
            }
          : { kind, principal };
      expect(
        await authority.admission!(current, 'syncCalendar', [owner.ownerId, sourceId], action)
      ).toBe('synced');
    }
    expect(agentChecks).toBe(1);
    expect(sourceChecks).toBe(3);
    expect(seen).toEqual(['agenda.events.read', 'agenda.events.read', 'agenda.events.read']);
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toHaveLength(3);
    await db.query('DELETE FROM isolated_sync_effects');
    const sync = (id: string) =>
      authority.admission!(current, 'syncCalendar', [owner.ownerId, id], action);
    permission = false;
    await expect(sync(sourceId)).rejects.toMatchObject({ statusCode: 403 });
    expect(sourceChecks).toBe(3);
    permission = true;
    await expect(sync(legacyId)).rejects.toMatchObject({ statusCode: 503 });
    expect(sourceChecks).toBe(3);
    await expect(sync(newEntityId())).rejects.toMatchObject({ statusCode: 403 });
    revokeBeforeConsume = true;
    await expect(sync(sourceId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'agenda_admission_changed'
    });
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toEqual([]);
    revokeBeforeConsume = false;
    await db.query('UPDATE isolated_source_authority SET enabled=1 WHERE id=?', [sourceId]);
    expect(await sync(sourceId)).toBe('synced');
    const { withInstalledSource: _installed, ...withoutSource } = options;
    const unavailable = await localAgendaAuthority(withoutSource);
    await expect(
      unavailable.admission!(current, 'syncCalendar', [owner.ownerId, sourceId], action)
    ).rejects.toMatchObject({ statusCode: 503 });
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toHaveLength(1);
    const { policy: _policy, ...withoutPolicy } = options;
    const noPolicy = await localAgendaAuthority(withoutPolicy);
    await expect(
      noPolicy.admission!(current, 'syncCalendar', [owner.ownerId, sourceId], action)
    ).rejects.toMatchObject({ statusCode: 503 });
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toHaveLength(1);
    await expect(
      authority.admission!(
        current,
        'mutateEvent',
        [
          owner.ownerId,
          sourceId,
          newEntityId(),
          {
            kind: 'delete',
            commandKey: 'unauthorized-delete',
            expectedRevisionAt: new Date().toISOString()
          }
        ],
        action
      )
    ).rejects.toMatchObject({ statusCode: 503 });
    expect((await store.sources(owner.ownerId)).map((source) => source.id)).toContain(legacyId);
    const checksBeforeBatch = sourceChecks;
    expect(
      await authority.admission!(current, 'syncCalendars', [owner.ownerId], () => sync(sourceId))
    ).toBe('synced');
    expect(sourceChecks).toBe(checksBeforeBatch + 1);
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toHaveLength(2);
    permission = false;
    await expect(
      authority.admission!(current, 'syncCalendars', [owner.ownerId], () => sync(sourceId))
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(sourceChecks).toBe(checksBeforeBatch + 1);
    permission = true;
    for (const missing of [unavailable, noPolicy])
      await expect(
        missing.admission!(current, 'syncCalendars', [owner.ownerId], action)
      ).rejects.toMatchObject({ statusCode: 503 });
    expect((await db.query('SELECT * FROM isolated_sync_effects')).rows).toHaveLength(2);
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});
