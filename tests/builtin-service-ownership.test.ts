import { describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import type { Pool } from 'pg';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { NativeAgentTools } from '@keeco/execution-plane';
import { createNativeAgentToolsPlugin } from '@keeco/execution-plane';
import { mountBusinessCapabilities } from '@keeco/plugins/composition';
import type { CapabilityPermissionPort } from '@keeco/plugins/catalog';

describe('builtin business service ownership', () => {
  it('uses the mounted directory service and retracts tools on disposal before allowing a remount', async () => {
    const context = new Context();
    let queries = 0;
    const pool = {
      async query() {
        queries++;
        return { rows: [], rowCount: 0 };
      }
    } as unknown as Pool;
    const permissions: CapabilityPermissionPort = {
      async assertCall() {
        return { scope: { kind: 'resources', contextIds: ['context'] } };
      },
      async contexts() {
        return {
          contexts: [
            { id: 'context', tenantId: 'tenant', name: 'test', kind: 'team', canRemember: true }
          ]
        };
      }
    };
    const options = { context, pool, permissions, knowledge: null };
    const business = await mountBusinessCapabilities(options);
    const target = new NativeAgentTools({ store: {} as RunStore, contributions: business.tools });
    const advertised = new Set<string>();
    const stopAdvertising = target.registerCapabilities({
      runFor: async () => {
        throw new Error('unused');
      },
      register: (definitions) => {
        for (const definition of definitions) advertised.add(definition.name);
        return () => {
          for (const definition of definitions) advertised.delete(definition.name);
        };
      }
    });
    const run = {
      id: 'run',
      input: {
        prompt: 'Find a colleague',
        tools: ['organization.people.search'],
        principal: {
          tenantId: 'test',
          workspaceId: 'default',
          source: 'http-session',
          delegatedBy: null,
          subject: { kind: 'user', id: 'actor' },
          accountAuthentication: {
            kind: 'account-session',
            accountId: 'actor',
            sessionId: 'session'
          }
        }
      } as RunRecord['input']
    } as RunRecord;
    try {
      expect(context.directory.service).toBe(business.directory);
      expect(advertised.has('organization.people.search')).toBe(true);
      await business.tools[0]!.run({}, run);
      expect(queries).toBe(1);
      await business.close();
      expect(context.get('directory')).toBeUndefined();
      expect(advertised.has('organization.people.search')).toBe(false);
      expect(target.canExecute('organization.people.search')).toBe(false);
      expect(target.describeCapability('organization.people.search')).toBeNull();
      await expect(business.tools[0]!.run({}, run)).rejects.toThrow('builtin_plugin_disposed');
      expect(queries).toBe(1);
      const next = await mountBusinessCapabilities(options);
      try {
        expect(next.directory).not.toBe(business.directory);
        await next.tools[0]!.run({}, run);
        expect(queries).toBe(2);
      } finally {
        await next.close();
      }
    } finally {
      stopAdvertising();
      await business.close();
      await target.close();
      await context.fiber.dispose();
    }
  });

  it('unmounts one module independently and retracts late worker contributions with their owner', async () => {
    const context = new Context();
    const fiber = context.plugin(createNativeAgentToolsPlugin({ store: {} as RunStore }));
    await fiber;
    const target = context.nativeAgentTools.target;
    const registered = new Set<string>();
    try {
      // The worker binds its business tools after its archived target mounts.
      const { z } = await import('zod');
      target.bindContributions([
        {
          id: 'research.fetch',
          description: 'test',
          schema: z.object({}),
          async run() {
            return {};
          }
        }
      ]);
      await target.mountOwners();
      target.registerCapabilities({
        runFor: async () => {
          throw new Error('unused');
        },
        register(definitions) {
          definitions.forEach((definition) => registered.add(definition.name));
          return () => {
            definitions.forEach((definition) => registered.delete(definition.name));
          };
        }
      });
      expect(registered.has('session.search')).toBe(true);
      expect(registered.has('project.search')).toBe(true);
      expect(registered.has('research.fetch')).toBe(true);
      for (const id of [
        'session.resource.read',
        'project.sessions.search',
        'git.status',
        'git.diff',
        'git.log',
        'git.commit',
        'git.review',
        'git.index_update',
        'git.commit_staged',
        'git.branch_change',
        'git.conflict_resolve',
        'git.operation',
        'workspace.files.list',
        'workspace.files.read',
        'workspace.files.glob',
        'workspace.files.search',
        'workspace.files.write',
        'workspace.files.edit',
        'workspace.files.remove',
        'workspace.files.observe',
        'workspace.files.mkdir',
        'workspace.files.move',
        'workspace.files.copy',
        'workspace.files.remove_node',
        'project.process.run',
        'project.process.review'
      ]) {
        expect(registered.has(id), id).toBe(true);
      }
      const owner = [...context.registry.values()].find(
        (entry) => entry.name === 'keeco-builtin-tools-session-management'
      );
      expect(owner?.fibers.length).toBe(1);
      await [...owner!.fibers][0]!.dispose();
      expect(target.canExecute('session.search')).toBe(false);
      expect(registered.has('session.search')).toBe(false);
      expect(registered.has('project.search')).toBe(true);
      expect(registered.has('research.fetch')).toBe(true);
      await fiber.dispose();
      expect(registered.size).toBe(0);
      expect(target.capabilities).toEqual([]);
    } finally {
      await context.fiber.dispose();
    }
  });
});
