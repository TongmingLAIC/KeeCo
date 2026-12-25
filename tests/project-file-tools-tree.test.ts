import { checkProjectFileStore } from './helpers/project-file-store-contract.js';
import { setLocalPluginAvailability } from './helpers/local-application-permissions.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import type { RunRecord } from '@keeco/agent-runtime';
import { openSqliteProjectFiles, sqliteProjects } from '@keeco/plugins/sessions';
import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { createProjectFileToolsAccess } from '@keeco/execution-plane';
import { taskModeAllowsTool } from '../packages/execution-plane/src/harness/task-mode.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

const names = ['observe', 'mkdir', 'move', 'copy', 'remove_node'] as const;
it('declares tree mutation modes and rejects model-owned authority and invalid revisions', () => {
  const tools = projectFileNativeTools(() => null);
  for (const name of names) {
    const tool = tools.find((entry) => entry.id === `workspace.files.${name}`)!;
    const args = {
      path: 'src',
      ...(name === 'move' || name === 'copy' ? { destination: 'lib' } : {}),
      ...(!['observe', 'mkdir'].includes(name) ? { expectedRevision: 'a'.repeat(64) } : {})
    };
    expect(tool.schema.safeParse(args).success).toBe(true);
    for (const extra of [
      { actor: { userId: 'other' } },
      { sessionId: 'other' },
      { projectId: 'other' },
      { signal: {} }
    ])
      expect(tool.schema.safeParse({ ...args, ...extra }).success).toBe(false);
    expect(tool.schema.safeParse({ ...args, path: '../outside' }).success).toBe(false);
    if ('expectedRevision' in args)
      expect(tool.schema.safeParse({ ...args, expectedRevision: 'guess' }).success).toBe(false);
    const facts = { sideEffect: tool.sideEffect!, executionPin: { capability: tool.id } };
    for (const mode of ['ask', 'plan'] as const)
      expect(taskModeAllowsTool(mode, facts)).toBe(name === 'observe');
    expect(taskModeAllowsTool('execute', facts)).toBe(true);
  }
});

it('uses session-owned real and persisted trees through native tools with conflicts, archive and identity gates', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-tree-tools-')));
  const directory = join(root, 'repository');
  await mkdir(directory);
  const key = randomBytes(32);
  const runtime = await startPersonalLocal(
    configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_tree_tools'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'tree-tools',
        state: async () => 'available',
        current: async () => ({ keyId: 'tree-tools', key }),
        historical: async () => null,
        close: async () => {},
        chooseProjectDirectory: async () => directory
      }
    }
  );
  try {
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-tree-tools'
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_tree_tools=${bootstrap.token}`
    };
    const post = async (url: string, payload: object) => {
      const response = await runtime.app.inject({ method: 'POST', url, payload, headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const actor = { tenantId: bootstrap.owner.tenantId, userId: bootstrap.owner.userId };
    const context = runtime.runtime.context;
    const projects = sqliteProjects(context.sqliteDatabase);
    const persisted = await projects.create(actor, {
      name: 'Stored',
      description: '',
      commandKey: 'tree-tools-stored'
    });
    expect(persisted.localFolder).toBeUndefined();
    const chosen = (await post('/api/v1/projects/local-folder/choose', {})).selection;
    const local = (
      await post('/api/v1/projects/local-folder/create', {
        name: 'Local',
        commandKey: 'tree-tools-local',
        selectionToken: chosen.token
      })
    ).project;
    const files = await openSqliteProjectFiles(context.sqliteDatabase);
    await setLocalPluginAvailability(runtime, headers, bootstrap.owner.ownerId, 'projects', [
      'projects.files.read',
      'projects.files.write'
    ]);
    for (const project of [persisted, local]) {
      const session = await context.personalLocalSessions.store.createSession({
        sessionId: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: 'default',
        ownerType: 'human',
        ownerId: actor.userId,
        title: 'Tree tools',
        now: new Date(),
        management: { commandKey: `tree-tools-${project.id}`, projectId: project.id }
      });
      const owner = project.id === local.id ? context.workspaceFiles : files;
      const access = createProjectFileToolsAccess({
        files: owner,
        target: (who, id) => files.target(who, id)
      });
      if (project.id === persisted.id)
        await checkProjectFileStore(files, access, actor, project.id, session.id);
      const tools = projectFileNativeTools(() => ({ projectFiles: access }));
      const run = {
        id: newEntityId(),
        workspaceId: 'default',
        input: {
          principal: {
            subject: { kind: 'user', id: actor.userId },
            tenantId: actor.tenantId,
            accountAuthentication: actor.userId
          },
          sessionContext: { sessionId: session.id }
        }
      } as unknown as RunRecord;
      const invoke = async (
        name: (typeof names)[number] | 'read' | 'glob',
        args: Record<string, unknown>,
        signal?: AbortSignal
      ) => {
        const tool = tools.find((entry) => entry.id === `workspace.files.${name}`)!;
        return (await tool.run(tool.schema.parse(args), run, signal, {
          callId: newEntityId()
        })) as Record<string, unknown>;
      };
      const path = 'long.txt';
      const lines = Array.from({ length: 85 }, (_, index) => `line ${index + 1}\r\n`);
      const written = await owner.write(actor, project.id, {
        path,
        content: lines.join(''),
        expectedVersion: 0
      });
      const first = await invoke('read', { path });
      expect(first).toMatchObject({
        text: lines.slice(0, 80).join(''),
        lineRange: { start: 1, end: 80 },
        nextLine: 81
      });
      expect(
        await invoke('read', {
          path,
          lines: { start: 81, count: 80 },
          expectedVersion: written.version
        })
      ).toMatchObject({
        text: lines.slice(80).join(''),
        lineRange: { start: 81, end: 85 },
        nextOffset: null
      });
      await owner.remove(actor, project.id, { path, expectedVersion: written.version });
      await invoke('mkdir', { path: 'src/empty' });
      await access.write({
        actor,
        sessionId: session.id,
        path: 'src/main.ts',
        content: 'original',
        expectedVersion: 0
      });
      const matches = await invoke('glob', { pattern: 'src/**/*.ts' });
      expect(matches).toEqual({ projectId: project.id, paths: ['src/main.ts'], truncated: false });
      expect(
        await invoke('read', {
          path: (matches.paths as string[])[0],
          lines: { start: 1, count: 1 }
        })
      ).toMatchObject({
        text: 'original',
        lineRange: { start: 1, end: 1 }
      });
      await expect(
        access.glob({
          actor: { ...actor, userId: newEntityId() },
          sessionId: session.id,
          pattern: '*'
        })
      ).rejects.toThrow();
      const observed = await invoke('observe', { path: 'src' });
      await invoke('copy', {
        path: 'src',
        destination: 'duplicate',
        expectedRevision: observed.revision
      });
      expect(
        (await owner.list(actor, project.id, 'duplicate')).entries.map((entry) => entry.name)
      ).toEqual(['empty', 'main.ts']);
      const copied = await owner.read(actor, project.id, 'duplicate/main.ts', 0);
      expect(copied.formatClass).toBe('text');
      if (copied.formatClass !== 'text') throw new Error('Expected copied text file');
      expect(copied.text).toBe('original');
      if (project.id === local.id)
        expect(await readFile(join(directory, 'duplicate/main.ts'), 'utf8')).toBe('original');
      await expect(
        invoke('copy', {
          path: 'src',
          destination: 'duplicate',
          expectedRevision: observed.revision
        })
      ).rejects.toThrow('project_file_exists');
      const duplicated = await invoke('observe', { path: 'duplicate' });
      await invoke('move', {
        path: 'duplicate',
        destination: 'moved',
        expectedRevision: duplicated.revision
      });
      await expect(invoke('observe', { path: 'duplicate' })).rejects.toThrow(
        'project_file_not_found'
      );
      const beforeEdit = await access.read({
        actor,
        sessionId: session.id,
        path: 'src/main.ts',
        offset: 0
      });
      await access.write({
        actor,
        sessionId: session.id,
        path: 'src/main.ts',
        content: 'changed',
        expectedVersion: beforeEdit.file.version
      });
      await expect(
        invoke('remove_node', { path: 'src', expectedRevision: observed.revision })
      ).rejects.toThrow('project_file_version_conflict');
      const moved = await invoke('observe', { path: 'moved' });
      await invoke('remove_node', { path: 'moved', expectedRevision: moved.revision });
      await expect(invoke('observe', { path: 'moved' })).rejects.toThrow('project_file_not_found');
      const aborted = new AbortController();
      aborted.abort();
      await expect(invoke('mkdir', { path: 'cancelled' }, aborted.signal)).rejects.toThrow();
      await expect(owner.observeNode(actor, project.id, 'cancelled')).rejects.toThrow();
      await expect(
        access.observe({
          actor: { ...actor, userId: newEntityId() },
          sessionId: session.id,
          path: 'src'
        })
      ).rejects.toThrow();
      const current = await projects.get(actor, project.id);
      await projects.update(actor, project.id, {
        name: current.name,
        description: current.description,
        lifecycle: 'archived',
        expectedRevision: current.revision
      });
      for (const name of ['mkdir', 'move', 'copy', 'remove_node'] as const) {
        const args = {
          path: 'src',
          ...(['move', 'copy'].includes(name) ? { destination: 'blocked' } : {}),
          ...(name !== 'mkdir' ? { expectedRevision: observed.revision } : {})
        };
        await expect(invoke(name, args)).rejects.toThrow('project_archived');
      }
    }
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it('honors cancellation while resolving the current project before dispatching a mutation', async () => {
  const controller = new AbortController();
  const createDirectory = vi.fn();
  const access = createProjectFileToolsAccess({
    files: { createDirectory } as never,
    target: async () => {
      controller.abort();
      return { projectId: newEntityId(), lifecycle: 'active' };
    }
  });
  await expect(
    access.mkdir({
      actor: { tenantId: newEntityId(), userId: newEntityId() },
      sessionId: newEntityId(),
      path: 'cancelled',
      signal: controller.signal
    })
  ).rejects.toThrow();
  expect(createDirectory).not.toHaveBeenCalled();
});
