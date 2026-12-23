import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import type { BoundTool, ExecutionPrincipal } from '@keeco/agent-runtime';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { openComposition } from '@keeco/plugins';
import { SqliteDatabase } from '@keeco/storage/local';
import { bundledPluginDocumentation } from '../apps/api/src/bundled-plugin-documentation.js';
import type { LocalPluginAuthority } from '../apps/api/src/local-plugin-authority.js';
import {
  localPluginComponents,
  withPluginComponentScope
} from '../apps/api/src/local-plugin-components.js';
import { memoizePluginOwner, withPluginOwnerScope } from '../apps/api/src/local-plugin-owner.js';
import { openLocalSkills } from '../apps/api/src/local-skills.js';
import { SessionCommandPlugins } from '../apps/api/src/session-command-plugins.js';

describe('plugin scope and static catalog caching', () => {
  it('memoizes owner reads per store identity and evicts rejected lookups', async () => {
    const storeA = { name: 'a' };
    const storeB = { name: 'b' };
    const loadA = vi.fn(async () => ({ id: 'owner-a' }));
    const loadB = vi.fn(async () => ({ id: 'owner-b' }));

    await withPluginOwnerScope(async () => {
      const [a1, a2, b1] = await Promise.all([
        memoizePluginOwner(storeA, 'device', loadA),
        memoizePluginOwner(storeA, 'device', loadA),
        memoizePluginOwner(storeB, 'device', loadB)
      ]);
      expect(a1).toEqual({ id: 'owner-a' });
      expect(a2).toEqual({ id: 'owner-a' });
      expect(b1).toEqual({ id: 'owner-b' });
      expect(loadA).toHaveBeenCalledTimes(1);
      expect(loadB).toHaveBeenCalledTimes(1);
    });

    const flaky = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('transient_owner_failure'))
      .mockResolvedValueOnce('recovered');
    await withPluginOwnerScope(async () => {
      await expect(memoizePluginOwner(storeA, 'device', flaky)).rejects.toThrow(
        'transient_owner_failure'
      );
      await expect(memoizePluginOwner(storeA, 'device', flaky)).resolves.toBe('recovered');
      expect(flaky).toHaveBeenCalledTimes(2);
    });
  });

  it('memoizes component resolution per submission and evicts rejected resolutions', async () => {
    const owner = {
      ownerId: newEntityId(),
      deviceId: newEntityId(),
      tenantId: 'tenant-1',
      userId: 'user-1'
    };
    const binding = {
      installationId: newEntityId(),
      packageId: newEntityId(),
      packageKey: '@keeco/plugins/todos',
      packageDigest: 'sha256:' + '1'.repeat(64),
      controlVersion: 1,
      componentId: 'host',
      resourceId: newEntityId()
    };
    const resolve = vi
      .fn<() => Promise<typeof binding | null>>()
      .mockRejectedValueOnce(new Error('transient_resolve_error'))
      .mockResolvedValue(binding);
    const assert = vi.fn(async () => {});
    const authority = { resolve, assert } as unknown as LocalPluginAuthority;
    const ownerFn = vi.fn(async () => owner);
    const components = localPluginComponents({
      owner: ownerFn,
      authority: () => authority
    });
    const principal: ExecutionPrincipal = {
      tenantId: owner.tenantId,
      workspaceId: 'default',
      subject: { kind: 'user', id: owner.userId },
      source: 'http-session',
      delegatedBy: null,
      localOwnerAuthentication: {
        kind: 'local-owner',
        ownerId: owner.ownerId,
        deviceId: owner.deviceId,
        proof: {
          kind: 'loopback',
          channel: 'loopback',
          verifiedAt: '2026-01-01T00:00:00.000Z'
        }
      }
    };
    const toolA: BoundTool = {
      capability: 'todos.list',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    };
    const toolB: BoundTool = {
      capability: 'todos.create',
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    };

    await withPluginComponentScope(() =>
      withPluginOwnerScope(async () => {
        const memoOwner = () => memoizePluginOwner(owner, 'device', ownerFn);
        const scoped = localPluginComponents({ owner: memoOwner, authority: () => authority });
        await expect(scoped.resolve(principal, toolA)).rejects.toThrow('transient_resolve_error');
        expect(await scoped.resolve(principal, toolA)).toEqual(binding);
        expect(await scoped.resolve(principal, toolB)).toEqual(binding);
        expect(resolve).toHaveBeenCalledTimes(2);
      })
    );

    await components.revalidate(principal, { ...toolA, component: binding });
    await components.revalidate(principal, { ...toolB, component: binding });
    expect(assert).toHaveBeenCalledTimes(2);
  });

  it('coalesces null-revision catalog preparation and skips re-ensuring when revision is unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-local-skills-cache-'));
    const db = await SqliteDatabase.open(join(root, 'skills.sqlite'));
    await db.query(
      'CREATE TABLE agent_runs(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,status TEXT NOT NULL,binding TEXT)'
    );
    const app = Fastify();
    const ctx = new Context();
    try {
      const composition = openComposition(ctx, [
        { id: 'coding', name: '@keeco/plugins/coding' },
        { id: 'automation-skills', name: '@keeco/automation/skills' }
      ]);
      const artifacts = new ArtifactService(
        new InMemoryArtifactMetaStore(),
        new InMemoryBlobStore()
      );
      const tenantId = newEntityId();
      const userId = newEntityId();
      const ownerId = newEntityId();
      let prepare!: (tenantId: string) => Promise<void>;
      let active = new Set(['@keeco/plugins/meeting']);
      let meetingCalls = 0;
      let releaseFirstPrepare!: () => void;
      const localSkills = await openLocalSkills({
        routes: ({ catalog }) => {
          prepare = (tenant) => catalog.prepareCatalog!(tenant, active);
        },
        app,
        composition,
        db,
        artifacts,
        workspaceId: 'default',
        context: ctx,
        actor: async () => ({ tenantId, userId, ownerId })
      });
      ctx.provide('meetingSkills', {
        ensure: async () => {
          meetingCalls += 1;
          if (meetingCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstPrepare = resolve;
            });
          }
        }
      });

      await localSkills.listInstalled({ tenantId, userId, ownerId }, true);
      expect(meetingCalls).toBe(0);
      expect(await localSkills.service.listSkills(tenantId)).toHaveLength(0);
      const firstPass = prepare(tenantId);
      // Wait until codingSkills + automationSkills have already created skill_owner_state
      // (so revision transitioned null -> N) while meeting preparation is still in flight.
      await vi.waitFor(async () => {
        const rows = (
          await db.query('SELECT revision FROM skill_owner_state WHERE tenant_id=?', [tenantId])
        ).rows;
        expect(rows.length).toBe(1);
        expect(meetingCalls).toBe(1);
      });
      // Concurrent caller arriving after null -> N must coalesce onto the in-flight pass.
      const secondPass = prepare(tenantId);
      releaseFirstPrepare();
      await Promise.all([firstPass, secondPass]);
      // Steady-state verification pass brings meetingCalls to 2, then caches the revision.
      expect(meetingCalls).toBe(2);

      await prepare(tenantId);
      expect(meetingCalls).toBe(2);

      await localSkills.service.createFromInstruction({
        tenantId,
        actor: userId,
        name: '用户技能',
        instruction: '推进一次存储修订'
      });
      active = new Set();
      await prepare(tenantId);
      expect(meetingCalls).toBe(2);
      active = new Set(['@keeco/plugins/meeting']);
      await prepare(tenantId);
      expect(meetingCalls).toBe(3);

      // Concurrent mutation during ensureCatalog must not mark the new revision as reconciled.
      let releaseMutatedPass!: () => void;
      let mutatedPassCalls = 0;
      const concurrentApp = Fastify();
      const concurrentCtx = new Context();
      try {
        const localSkillsConcurrent = await openLocalSkills({
          routes: ({ catalog }) => {
            prepare = (tenant) => catalog.prepareCatalog!(tenant, active);
          },
          app: concurrentApp,
          composition: openComposition(concurrentCtx, [
            { id: 'coding', name: '@keeco/plugins/coding' },
            { id: 'automation-skills', name: '@keeco/automation/skills' }
          ]),
          db,
          artifacts,
          workspaceId: 'default',
          context: concurrentCtx,
          actor: async () => ({ tenantId, userId, ownerId })
        });
        concurrentCtx.provide('meetingSkills', {
          ensure: async () => {
            mutatedPassCalls += 1;
            if (mutatedPassCalls === 1) {
              await new Promise<void>((resolve) => {
                releaseMutatedPass = resolve;
              });
            }
          }
        });
        const inFlight = prepare(tenantId);
        await vi.waitFor(() => expect(mutatedPassCalls).toBe(1));
        await localSkillsConcurrent.service.createFromInstruction({
          tenantId,
          actor: userId,
          name: '并发写入',
          instruction: '确保并发写入不会被误标记为已校准'
        });
        releaseMutatedPass();
        await inFlight;
        expect(mutatedPassCalls).toBe(2);
      } finally {
        await concurrentCtx.fiber.dispose();
        await concurrentApp.close();
      }

      // Continuous revision bumps during preparation must stop after 2 bounded passes without hanging.
      let noisyCalls = 0;
      const noisyApp = Fastify();
      const noisyCtx = new Context();
      try {
        const localSkillsNoisy = await openLocalSkills({
          routes: ({ catalog }) => {
            prepare = (tenant) => catalog.prepareCatalog!(tenant, active);
          },
          app: noisyApp,
          composition: openComposition(noisyCtx, [
            { id: 'coding', name: '@keeco/plugins/coding' },
            { id: 'automation-skills', name: '@keeco/automation/skills' }
          ]),
          db,
          artifacts,
          workspaceId: 'default',
          context: noisyCtx,
          actor: async () => ({ tenantId, userId, ownerId })
        });
        noisyCtx.provide('meetingSkills', {
          ensure: async () => {
            noisyCalls += 1;
            await localSkillsNoisy.service.createFromInstruction({
              tenantId,
              actor: userId,
              name: `持续写入-${noisyCalls}`,
              instruction: `第 ${noisyCalls} 次`
            });
          }
        });
        await prepare(tenantId);
        expect(noisyCalls).toBe(2);
      } finally {
        await noisyCtx.fiber.dispose();
        await noisyApp.close();
      }
    } finally {
      await ctx.fiber.dispose();
      await app.close();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns empty documentation without polluting cache, clones cached docs, and keys command seeding by subjectKind', async () => {
    expect(bundledPluginDocumentation('unknown-plugin-' + newEntityId())).toEqual([]);
    const meetingDocs = bundledPluginDocumentation('meeting');
    const originalCount = meetingDocs.length;
    expect(originalCount).toBeGreaterThan(0);
    meetingDocs.pop();
    expect(bundledPluginDocumentation('meeting')).toHaveLength(originalCount);

    const ctx = new Context();
    try {
      const plugins = new SessionCommandPlugins(ctx);
      const userRows = [{ installation: { id: 'u1' } }];
      const serviceRows = [{ installation: { id: 's1' } }];
      const listInstallations = vi.fn(async (actor: { subjectKind: string }) =>
        actor.subjectKind === 'user' ? userRows : serviceRows
      );
      const seedSpy = vi
        .spyOn(
          plugins as unknown as {
            seed(actor: {
              tenantId: string;
              subjectId: string;
              subjectKind: 'user' | 'service';
            }): Promise<unknown[]>;
          },
          'seed'
        )
        .mockImplementation(async (actor) => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return listInstallations(actor);
        });

      const [a, b, c] = await Promise.all([
        plugins.ensure({ tenantId: 't1', subjectId: 'same', subjectKind: 'user' }, 'compact'),
        plugins.ensure({ tenantId: 't1', subjectId: 'same', subjectKind: 'user' }, 'compact'),
        plugins.ensure({ tenantId: 't1', subjectId: 'same', subjectKind: 'service' }, 'compact')
      ]);
      expect(a).toBe(userRows);
      expect(b).toBe(userRows);
      expect(c).toBe(serviceRows);
      expect(seedSpy).toHaveBeenCalledTimes(2);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
