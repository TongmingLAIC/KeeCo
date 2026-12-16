import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import type { ProjectView } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  groupLocalProjectNavigation,
  localPeerProjectNavigation
} from '../apps/api/src/project-navigation.js';
import { peerSessionOverview } from '../apps/api/src/peer-session-overview.js';
import { registerProjectRoutes } from '../apps/api/src/projects.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const project = (path?: string, extra: Partial<ProjectView> = {}): ProjectView => ({
  id: newEntityId(),
  name: 'existing-project',
  description: '',
  lifecycle: 'active',
  revision: 1,
  sessionCount: 1,
  createdAt: '2026-10-22T00:00:00Z',
  updatedAt: '2026-10-22T00:00:00Z',
  ...(path ? { localFolder: { path } } : {}),
  ...extra
});

it('groups the same directory across sources and symlinks with a stable existing ID', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-navigation-'));
  roots.push(root);
  const directory = join(root, 'project');
  const alias = join(root, 'alias');
  await mkdir(directory);
  await symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const first = project(directory);
  const second = project(undefined, {
    name: 'different name',
    externalAgent: { provider: 'codex', projectPath: alias, resumeSupported: false }
  });
  const result = await groupLocalProjectNavigation([second, first]);
  expect(result.map((entry) => entry.navigationGroupId)).toEqual([first.id, first.id]);
  expect(
    (await groupLocalProjectNavigation([first, second])).map((entry) => entry.navigationGroupId)
  ).toEqual([first.id, first.id]);
  expect(first.navigationGroupId).toBeUndefined();
  expect(result.map((entry) => entry.id)).toEqual([second.id, first.id]);
});

it('keeps same-name projects, missing paths, relative paths, lifecycle and explicit folder overrides separate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-navigation-'));
  roots.push(root);
  const path = join(root, 'one', 'existing-project');
  const entries = [
    project(path),
    project(join(root, 'two', 'existing-project')),
    project(),
    project(),
    project('relative'),
    project('relative'),
    project(path, { lifecycle: 'archived' }),
    project(join(root, 'override'), {
      externalAgent: { provider: 'codex', projectPath: path, resumeSupported: false }
    })
  ];
  expect(
    (await groupLocalProjectNavigation(entries)).every((entry) => !entry.navigationGroupId)
  ).toBe(true);
  expect(
    (await groupLocalProjectNavigation([entries[0]!, project(path)]))[1]!.navigationGroupId
  ).toBe(entries[0]!.id);
});

it('groups only local responses and never across resource actors', async () => {
  const app = Fastify();
  let local = true;
  const owner = { tenantId: newEntityId(), userId: newEntityId() };
  const other = { tenantId: newEntityId(), userId: newEntityId() };
  const own = [project('/missing/same-directory'), project('/missing/same-directory')];
  const foreign = project('/missing/same-directory');
  app.addHook('onRequest', async (request) => {
    Object.assign(request, {
      resourceActors: [owner, other],
      ...(local
        ? { localActor: owner }
        : { sessionPrincipal: { user: { id: owner.userId, tenantId: owner.tenantId } } })
    });
  });
  registerProjectRoutes(app, {
    projects: {
      list: async (actor: typeof owner) => ({
        available: true,
        projects: actor.userId === owner.userId ? own : [foreign]
      })
    },
    localFolders: {}
  } as Parameters<typeof registerProjectRoutes>[1]);
  try {
    const result = (await app.inject('/api/v1/projects')).json();
    expect(result.projects.filter((entry: ProjectView) => entry.navigationGroupId)).toHaveLength(2);
    expect(
      result.projects.find((entry: ProjectView) => entry.id === foreign.id).navigationGroupId
    ).toBeUndefined();
    local = false;
    expect(
      (await app.inject('/api/v1/projects'))
        .json()
        .projects.every((entry: ProjectView) => !entry.navigationGroupId)
    ).toBe(true);
  } finally {
    await app.close();
  }
});

it('projects local owner sessions onto the desktop group without sending paths or changing ownership', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const path = join(process.cwd(), 'apps', 'api');
  const representative = project(path, {
    appearance: { kind: 'icon', color: 'blue', value: 'star' }
  });
  const member = project(undefined, {
    name: '外部代理',
    createdAt: '2026-10-23T00:00:00Z',
    appearance: { kind: 'emoji', value: '📊', color: 'green' }
  });
  const separate = project(join(process.cwd(), 'apps', 'mobile'));
  const empty = project(undefined, { name: '空项目', sessionCount: 0 });
  const memberSession = newEntityId();
  const separateSession = newEntityId();
  const sessions = [memberSession, separateSession].map((id) => ({ id, lifecycle: 'open' }));
  const summaries = {
    [memberSession]: { id: member.id, name: member.name },
    [separateSession]: { id: separate.id, name: separate.name }
  };
  const navigation = localPeerProjectNavigation(
    {
      async list(subject) {
        expect(subject).toEqual(actor);
        return { available: true, projects: [member, separate, representative, empty] };
      }
    },
    {
      async sources(subject, kind, ids) {
        expect(subject).toEqual(actor);
        expect(kind).toBe('project');
        expect(ids).toContain(representative.id);
        return { [member.id]: { provider: 'codex', projectPath: path, resumeSupported: false } };
      }
    }
  );
  const run = {
    title: '每日简报',
    scheduledTask: true,
    scheduledTaskId: newEntityId(),
    scheduledTaskName: '每日简报',
    scheduledAt: '2026-12-14T00:00:00.000Z'
  };
  const routes = {
    admission: { liveRootRun: async () => null },
    projects: {
      sessionProjectSummaries: async () => summaries,
      list: async () => ({ available: true, projects: [member, separate] })
    },
    automationSessions: async (subject: typeof actor, ids: string[]) => {
      expect(subject).toEqual(actor);
      expect(ids).toEqual([memberSession, separateSession]);
      return { [memberSession]: run };
    }
  } as unknown as Parameters<typeof peerSessionOverview>[0];
  const withProjectRead = <T>(task: () => Promise<T>) => task();
  const local = (includeMetadata = false) =>
    peerSessionOverview(routes, undefined, actor, sessions, {
      withProjectRead,
      projectNavigation: navigation,
      includeProjects: true,
      includeMetadata
    });
  const legacy = await local();
  expect(legacy.projects).toBeUndefined();
  expect(legacy.sessions).toEqual({
    [memberSession]: { project: { id: representative.id, name: representative.name } },
    [separateSession]: { project: { id: separate.id, name: separate.name } }
  });
  representative.name = '电脑上的新标题';
  const first = await local(true);
  expect(first.sessions[memberSession]).toEqual({
    ...run,
    project: {
      id: representative.id,
      name: representative.name,
      appearance: representative.appearance
    }
  });
  expect(first.projects).toEqual([
    first.sessions[memberSession]?.project,
    first.sessions[separateSession]?.project,
    { id: empty.id, name: empty.name }
  ]);
  const cloud = await peerSessionOverview(routes, undefined, actor, sessions, {
    withProjectRead,
    includeMetadata: true
  });
  expect(cloud.projects).toBeUndefined();
  expect(cloud.sessions[memberSession]).toEqual({
    ...run,
    project: { id: member.id, name: member.name, appearance: member.appearance }
  });

  const denied = await peerSessionOverview(routes, undefined, actor, sessions, {
    withProjectRead: async (task) => {
      await task();
      throw Object.assign(new Error(), { applicationPublicMessage: '访问已撤销', statusCode: 403 });
    },
    projectNavigation: navigation,
    includeProjects: true,
    includeMetadata: true
  });
  expect(denied.projects).toBeUndefined();
  expect(denied.sessions).toEqual({ [memberSession]: run, [separateSession]: {} });
});

it('reads at most 64 active projects once for an authorized owner with no sessions', async () => {
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const entries = Array.from({ length: 66 }, () => project(undefined, { sessionCount: 0 }));
  entries[0]!.lifecycle = 'archived';
  let reads = 0;
  const routes = {
    projects: {
      async list() {
        reads++;
        return { available: true, projects: entries };
      }
    }
  } as unknown as Parameters<typeof peerSessionOverview>[0];
  const read = (includeProjects: boolean) =>
    peerSessionOverview(routes, undefined, actor, [], {
      withProjectRead: (task) => task(),
      includeMetadata: true,
      includeProjects
    });
  const first = await read(true);
  expect(first.projects).toEqual(entries.slice(1, 65).map(({ id, name }) => ({ id, name })));
  expect((await read(false)).projects).toBeUndefined();
  expect(reads).toBe(1);
});
