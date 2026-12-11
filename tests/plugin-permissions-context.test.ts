import type { StorageEngine } from '@keeco/storage';
import type { RunRecord } from '@keeco/agent-runtime';
import type {
  CapabilityPermissionPort,
  PermissionContext,
  PermissionScope
} from '@keeco/plugin-permissions';
import { describe, expect, it } from 'vitest';
import { authorizeContexts } from '../packages/plugin-permissions/src/context.js';

function createRun(sessionId?: string): RunRecord {
  return {
    input: {
      principal: {
        subject: { kind: 'user', id: 'user-1' }
      },
      ...(sessionId ? { sessionContext: { sessionId } } : {})
    }
  } as unknown as RunRecord;
}

function createSharedSessionEngine(memberIds: readonly string[]): StorageEngine {
  return {
    async query(sql: string) {
      if (sql.includes('FROM session_memberships')) {
        return {
          rows: memberIds.map((id) => ({ principal_id: id })),
          changes: memberIds.length
        };
      }
      return {
        rows: memberIds.map((id) => ({ id })),
        changes: memberIds.length
      };
    }
  } as unknown as StorageEngine;
}

describe('authorizeContexts revalidate()', () => {
  it('rejects when assertCall narrows live scope.contextIds mid-flight', async () => {
    let scope: PermissionScope = {
      kind: 'resources',
      contextIds: ['ctx-a', 'ctx-b']
    };
    const allContexts: PermissionContext[] = [
      { id: 'ctx-a', tenantId: 'tenant-a', name: 'Org A', kind: 'tenant', canRemember: true },
      { id: 'ctx-b', tenantId: 'tenant-b', name: 'Org B', kind: 'tenant', canRemember: true }
    ];
    const permissions: CapabilityPermissionPort = {
      async assertCall() {
        return { scope };
      },
      async contexts() {
        return { contexts: allContexts };
      }
    };

    const authorized = await authorizeContexts({
      engine: createSharedSessionEngine([]),
      permissions,
      run: createRun(),
      capability: 'knowledge.sources.read',
      domain: 'knowledge',
      args: {}
    });
    expect(authorized.contexts.map((c) => c.id)).toEqual(['ctx-a', 'ctx-b']);

    // Scope is narrowed to ['ctx-a'] while the account still retains both contexts.
    scope = { kind: 'resources', contextIds: ['ctx-a'] };
    await expect(authorized.revalidate()).rejects.toThrow('permission_scope_changed');
  });

  it('rejects when assertCall returns a non-resources scope on revalidate', async () => {
    let scope: PermissionScope = { kind: 'resources', contextIds: ['ctx-a'] };
    const permissions: CapabilityPermissionPort = {
      async assertCall() {
        return { scope };
      },
      async contexts() {
        return {
          contexts: [
            { id: 'ctx-a', tenantId: 'tenant-a', name: 'Org A', kind: 'tenant', canRemember: true }
          ]
        };
      }
    };

    const authorized = await authorizeContexts({
      engine: createSharedSessionEngine([]),
      permissions,
      run: createRun(),
      capability: 'knowledge.sources.read',
      domain: 'knowledge',
      args: {}
    });

    scope = { kind: 'call', sessionId: 'sess-1', argumentsDigest: 'abc' };
    await expect(authorized.revalidate()).rejects.toThrow('permission_scope_invalid');
  });

  it('rejects when acceptsContext, tenantId, or shared personal-kind constraint fails on revalidate', async () => {
    let liveContext: PermissionContext = {
      id: 'ctx-a',
      tenantId: 'tenant-a',
      name: 'Org A',
      kind: 'tenant',
      canRemember: true
    };
    const permissions: CapabilityPermissionPort = {
      async assertCall() {
        return { scope: { kind: 'resources', contextIds: ['ctx-a'] } };
      },
      async contexts() {
        return { contexts: [liveContext] };
      }
    };

    const authorized = await authorizeContexts({
      engine: createSharedSessionEngine(['user-2']),
      permissions,
      run: createRun('sess-shared'),
      capability: 'organization.people.search',
      domain: 'directory',
      acceptsContext: (ctx) => ctx.canRemember,
      args: {}
    });
    expect(authorized.shared).toBe(true);
    expect(authorized.contexts.map((c) => c.id)).toEqual(['ctx-a']);

    // Unchanged state passes revalidation.
    await expect(authorized.revalidate()).resolves.toBeUndefined();

    // Domain acceptsContext predicate flips false mid-flight.
    liveContext = { ...liveContext, canRemember: false };
    await expect(authorized.revalidate()).rejects.toThrow('permission_scope_changed');

    // Context kind flips to personal in a shared session.
    liveContext = { ...liveContext, canRemember: true, kind: 'personal' };
    await expect(authorized.revalidate()).rejects.toThrow('permission_scope_changed');

    // Context tenantId changes mid-flight.
    liveContext = { ...liveContext, kind: 'tenant', tenantId: 'tenant-other' };
    await expect(authorized.revalidate()).rejects.toThrow('permission_scope_changed');
  });
});
