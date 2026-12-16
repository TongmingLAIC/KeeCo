import { createProjectToolsAccess } from '../packages/execution-plane/src/project-tools.js';
import { createProjectFileToolsAccess } from '../packages/execution-plane/src/project-file-tools.js';
import { openSqliteProjectFiles } from '@keeco/plugins/sessions';
import { localProjectContextSource } from '../apps/api/src/local-project-context.js';
import { projectContextContributor } from '@keeco/execution-plane';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  openSqliteProjects,
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  openSqliteSessionStore
} from '@keeco/session';
import type { RunRecord } from '@keeco/agent-runtime';
import { WorkManagement } from '../packages/plugins/src/modules/work-management/service.js';
import { SqlWorkManagementReader } from '../packages/plugins/src/modules/work-management/reader.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-project-management-policy-'));
  const db = await SqliteDatabase.open(join(root, 'test.db'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const actor = { tenantId: owner.tenantId, userId: owner.userId };
    await openSqliteSessionStore(db);
    const projects = await openSqliteProjects(db);
    const core = createMemorySessionCore();
    const sessions = new InMemorySessionStore(core),
      admission = new InMemorySessionAdmission(core);
    const session = await sessions.createSession({
      tenantId: actor.tenantId,
      workspaceId: 'default',
      sessionId: newEntityId(),
      ownerType: 'human',
      ownerId: actor.userId,
      title: 'Source',
      now: new Date()
    });
    const run = {
      id: newEntityId(),
      workspaceId: 'default',
      input: {
        principal: {
          tenantId: actor.tenantId,
          workspaceId: 'default',
          subject: { kind: 'user', id: actor.userId },
          delegatedBy: null,
          source: 'http-session'
        },
        sessionContext: { sessionId: session.id }
      }
    } as RunRecord;
    const denied = new Set<string>();
    const asserted: Record<string, unknown>[] = [];
    const permissions = {
      assertCall: async (_run: unknown, _operation: string, args: Record<string, unknown>) => {
        asserted.push(args);
        return {
          scope: { kind: 'resources' as const, contextIds: [actor.userId] }
        };
      },
      contexts: async () => ({
        contexts: [
          {
            id: actor.userId,
            tenantId: actor.tenantId,
            name: 'Owner',
            kind: 'personal',
            canRemember: true
          }
        ]
      }),
      applicationPolicyKey: (capability: string) =>
        capability.startsWith('projects.') || capability.startsWith('sessions.')
          ? 'application:' + capability.split('.')[0]
          : undefined,
      async withApplicationPolicy<T>(_source: unknown, capability: string, task: () => Promise<T>) {
        if (denied.has(capability)) throw new Error('application denied');
        const result = await task();
        if (denied.has(capability)) throw new Error('application denied');
        return result;
      }
    };
    const management = new WorkManagement({
      permissions,
      services: {
        projects,
        sessions,
        admission,
        questions: sessions,
        reader: new SqlWorkManagementReader(sqliteEngine(db))
      },
      reconcileMessages: async () => {}
    });
    return {
      db,
      actor,
      projects,
      denied,
      asserted,
      run,
      management,
      close: async () => {
        await db.close();
        await rm(root, { recursive: true, force: true });
      }
    };
  } catch (error) {
    await db.close();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

it.each(['projects.create', 'sessions.read'])(
  'guards native project creation with %s without changing the original ledger',
  async (permission) => {
    const w = await world();
    try {
      w.denied.add(permission);
      await expect(
        w.management.execute(
          'project.create',
          { name: 'Secret', description: '' },
          w.run,
          newEntityId()
        )
      ).rejects.toThrow('application denied');
      expect((await w.projects.list(w.actor)).projects).toHaveLength(0);
      w.denied.clear();
      expect(
        await w.management.execute(
          'project.create',
          { name: 'Restored', description: '' },
          w.run,
          newEntityId()
        )
      ).toHaveProperty('project');
    } finally {
      await w.close();
    }
  }
);

it('guards native session metadata reads with the current session application permission', async () => {
  const w = await world();
  try {
    w.denied.add('sessions.read');
    await expect(w.management.execute('session.current', {}, w.run, newEntityId())).rejects.toThrow(
      'application denied'
    );
  } finally {
    await w.close();
  }
});

it('authorizes a call by the arguments the model declared, not by schema defaults', async () => {
  const w = await world();
  try {
    const declared = { query: 'Source' };
    const parsed = { query: 'Source', offset: 0, limit: 20, lifecycle: 'open' };
    await w.management.execute('session.search', parsed, w.run, newEntityId(), undefined, declared);
    expect(w.asserted.length).toBeGreaterThan(0);
    for (const args of w.asserted) expect(args).toEqual(declared);
  } finally {
    await w.close();
  }
});

it('rechecks the project application when a captured model context is consumed again', async () => {
  const w = await world();
  try {
    const project = await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Private context',
      description: ''
    });
    const source = localProjectContextSource({
      projects: w.projects,
      files: { target: async () => ({ projectId: project.id, lifecycle: 'active' as const }) },
      materials: { list: async () => [] },
      application: {
        async withPermissions<T>(
          _actor: typeof w.actor,
          required: readonly string[],
          task: () => Promise<T>
        ) {
          if (required.some((permission) => w.denied.has(permission)))
            throw new Error('application denied');
          const result = await task();
          if (required.some((permission) => w.denied.has(permission)))
            throw new Error('application denied');
          return result;
        }
      }
    } as Parameters<typeof localProjectContextSource>[0]);
    const contributor = projectContextContributor(source);
    const request = {
      runId: w.run.id,
      principal: w.run.input.principal!,
      scope: { tenantId: w.actor.tenantId, workspaceId: 'default' },
      sessionId: w.run.input.sessionContext!.sessionId
    };
    const captured = await contributor.contribute(request);
    expect(captured).toContain('Private context');
    w.denied.add('projects.read');
    await expect(contributor.validate!(request, captured!)).rejects.toThrow('application denied');
  } finally {
    await w.close();
  }
});

it('guards native managed-file writes before the original SQL mutation', async () => {
  const w = await world();
  try {
    const files = await openSqliteProjectFiles(w.db);
    const project = await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Managed files',
      description: ''
    });
    const guard = {
      async withPermissions<T>(
        _actor: typeof w.actor,
        required: readonly string[],
        task: () => Promise<T>
      ) {
        if (required.some((permission) => w.denied.has(permission)))
          throw new Error('application denied');
        return task();
      }
    };
    const tools = createProjectFileToolsAccess(
      { files, target: async () => ({ projectId: project.id, lifecycle: 'active' as const }) },
      guard
    );
    w.denied.add('projects.files.write');
    const input = {
      actor: w.actor,
      sessionId: w.run.input.sessionContext!.sessionId,
      path: 'private.txt',
      content: 'protected',
      expectedVersion: 0
    };
    await expect(tools.write(input)).rejects.toThrow('application denied');
    expect((await files.list(w.actor, project.id)).entries).toHaveLength(0);
    w.denied.clear();
    await tools.write(input);
    w.denied.add('projects.files.read');
    await expect(
      tools.glob({ actor: input.actor, sessionId: input.sessionId, pattern: '*.txt' })
    ).rejects.toThrow('application denied');
    expect(await files.read(w.actor, project.id, 'private.txt')).toMatchObject({
      text: 'protected'
    });
  } finally {
    await w.close();
  }
});

it.each(['projects.read', 'sessions.read', 'sessions.read-after-source'])(
  'intersects native project history with %s before disclosure',
  async (permission) => {
    const w = await world();
    try {
      const project = await w.projects.create(w.actor, {
        commandKey: newEntityId(),
        name: 'History project',
        description: ''
      });
      const guard = {
        async withPermissions<T>(
          _actor: typeof w.actor,
          required: readonly string[],
          task: () => Promise<T>
        ) {
          if (required.some((capability) => w.denied.has(capability)))
            throw new Error('application denied');
          return task();
        }
      };
      const tools = createProjectToolsAccess(
        {
          forRead: async () => null,
          searchSessions: async () => {
            if (permission === 'sessions.read-after-source') w.denied.add('sessions.read');
            return {
              project,
              hits: [
                {
                  sessionId: w.run.input.sessionContext!.sessionId,
                  sessionTitle: 'Protected history',
                  itemId: newEntityId(),
                  kind: 'user_message',
                  excerpt: 'private content',
                  updatedAt: new Date().toISOString()
                }
              ]
            };
          }
        },
        {
          readDocument: async () => {
            throw new Error('not used');
          }
        },
        undefined,
        { projectApplication: guard, sessionApplication: guard }
      );
      w.denied.add(permission);
      await expect(
        tools.searchSessions({
          actor: w.actor,
          sessionId: w.run.input.sessionContext!.sessionId,
          query: 'private',
          limit: 10
        })
      ).rejects.toThrow('application denied');
    } finally {
      await w.close();
    }
  }
);

it('searches only the actor projects by literal, case-insensitive text', async () => {
  const w = await world();
  try {
    const reader = new SqlWorkManagementReader(sqliteEngine(w.db));
    const create = (name: string) =>
      w.projects.create(w.actor, { commandKey: newEntityId(), name, description: '' });
    const quarterly = await create('Quarterly 100% Review');
    await create('Quarterly 1000 Review');
    expect(await reader.searchProjects([w.actor], 'all', 'quarterly 100%', 10, 0)).toEqual([
      { id: quarterly.id }
    ]);
    expect(await reader.searchProjects([], 'all', '', 10, 0)).toEqual([]);
    expect(
      await reader.searchProjects([{ ...w.actor, userId: newEntityId() }], 'all', '', 10, 0)
    ).toEqual([]);
    expect(await reader.projectOwner(quarterly.id)).toEqual({
      tenant_id: w.actor.tenantId,
      owner_user_id: w.actor.userId
    });
  } finally {
    await w.close();
  }
});
