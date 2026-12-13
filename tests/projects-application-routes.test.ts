import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, SqliteOwnerError } from '@keeco/storage';
import {
  openSqliteProjects,
  openSqliteProjectFiles,
  openSqliteSessionStore
} from '@keeco/plugins/sessions';
import { registerProjectRoutes } from '../apps/api/src/projects.js';
import {
  projectApplicationFailureOf,
  projectApplicationGuardOf
} from '../apps/api/src/project-application-policy.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

async function world(afterSource?: (denied: Set<string>) => void) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-project-policy-'));
  const db = await SqliteDatabase.open(join(root, 'test.db'));
  const owner = await ensureTestLocalOwner(db);
  const sessions = await openSqliteSessionStore(db);
  const projects = await openSqliteProjects(db);
  const files = await openSqliteProjectFiles(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const denied = new Set<string>();
  const app = Fastify();
  app.decorateRequest('localActor', null);
  app.addHook('preHandler', async (request) => {
    request.localActor = { ...actor, ownerId: owner.ownerId };
  });
  const projectApplication = {
    async withPermissions<T>(
      principal: typeof actor,
      required: readonly string[],
      task: () => Promise<T>
    ) {
      expect(principal).toEqual(actor);
      const check = () => {
        const capability = required.find((permission) => denied.has(permission));
        if (capability)
          throw Object.assign(new Error('项目权限已拒绝'), {
            applicationCapability: capability,
            applicationPublicMessage: '项目权限已拒绝'
          });
      };
      check();
      const result = await task();
      check();
      return result;
    }
  };
  // Boundary adapter controls revocation timing; all project persistence is real SQLite.
  registerProjectRoutes(app, {
    projects,
    files,
    projectApplication,
    sessionApplication: projectApplication,
    nativeSources: {
      sources: async () => {
        afterSource?.(denied);
        return {};
      }
    }
  } as Parameters<typeof registerProjectRoutes>[1]);
  await app.ready();
  return {
    app,
    db,
    projects,
    files,
    sessions,
    actor,
    denied,
    close: async () => {
      await app.close();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('serves only the authorized project revision and rechecks access before returning bytes', async () => {
  const w = await world();
  try {
    const project = await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Preview',
      description: ''
    });
    const file = await w.files.write(w.actor, project.id, {
      path: 'note.md',
      content: '# original',
      expectedVersion: 0
    });
    const url = `/api/v1/projects/${project.id}/files/content?path=note.md&expectedVersion=${file.version}`;
    const response = await w.app.inject(url);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toBe('# original');
    expect(response.headers['cache-control']).toContain('no-store');
    const pinned = await w.app.inject(url + '&expectedDigest=' + file.digest);
    expect(pinned.statusCode, pinned.body).toBe(200);
    expect(pinned.body).toBe('# original');
    const differentDigest = await w.app.inject(url + '&expectedDigest=' + '0'.repeat(64));
    expect(differentDigest.statusCode, differentDigest.body).toBe(409);
    expect(differentDigest.body).not.toContain('# original');
    expect(
      (await w.app.inject(url.replace(/expectedVersion=.*/, 'expectedVersion=99'))).statusCode
    ).toBe(409);
    w.denied.add('projects.files.read');
    expect((await w.app.inject(url)).statusCode).toBe(403);
    w.denied.clear();
    const read = w.files.readBytes.bind(w.files);
    vi.spyOn(w.files, 'readBytes').mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      w.denied.add('projects.files.read');
      return result;
    });
    const revoked = await w.app.inject(url);
    expect(revoked.statusCode, revoked.body).toBe(403);
    expect(revoked.body).not.toContain('# original');
  } finally {
    await w.close();
  }
});

it('refuses project creation before persistence and recovers after explicit restoration', async () => {
  const w = await world();
  try {
    const payload = { commandKey: newEntityId(), name: 'Private project', description: '' };
    w.denied.add('projects.create');
    const refused = await w.app.inject({ method: 'POST', url: '/api/v1/projects', payload });
    expect(refused.statusCode, refused.body).toBe(403);
    expect((await w.projects.list(w.actor)).projects).toHaveLength(0);
    w.denied.clear();
    const restored = await w.app.inject({ method: 'POST', url: '/api/v1/projects', payload });
    expect(restored.statusCode, restored.body).toBe(200);
    expect((await w.projects.list(w.actor)).projects).toHaveLength(1);
  } finally {
    await w.close();
  }
});

it('does not expose project titles when read access is denied', async () => {
  const w = await world();
  try {
    await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Secret project',
      description: ''
    });
    w.denied.add('projects.read');
    const result = await w.app.inject('/api/v1/projects');
    expect(result.statusCode, result.body).toBe(403);
    expect(result.json().error.code).toBe('project_application_denied');
    expect(result.body).not.toContain('Secret project');
  } finally {
    await w.close();
  }
});

it('rechecks application read after awaited source decoration before exposing titles', async () => {
  const w = await world((denied) => denied.add('projects.read'));
  try {
    await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Late secret',
      description: ''
    });
    const result = await w.app.inject('/api/v1/projects');
    expect(result.statusCode, result.body).toBe(403);
    expect(result.body).not.toContain('Late secret');
  } finally {
    await w.close();
  }
});

it('intersects project assignment with the session manage permission', async () => {
  const w = await world();
  try {
    const session = await w.sessions.createSession({
      tenantId: w.actor.tenantId,
      workspaceId: 'default',
      sessionId: newEntityId(),
      ownerType: 'human',
      ownerId: w.actor.userId,
      title: 'Session',
      now: new Date()
    });
    const project = await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'Target',
      description: ''
    });
    w.denied.add('sessions.manage');
    const result = await w.app.inject({
      method: 'POST',
      url: '/api/v1/sessions/' + session.id + '/project',
      payload: { projectId: project.id, expectedRevision: session.revision }
    });
    expect(result.statusCode, result.body).toBe(403);
    expect(result.json().error.code).toBe('session_application_denied');
    expect((await w.projects.sessionProjects(w.actor, [session.id]))[session.id]).toBeUndefined();
  } finally {
    await w.close();
  }
});

it('preserves the denying application when project history requires session access', async () => {
  const w = await world();
  try {
    const project = await w.projects.create(w.actor, {
      commandKey: newEntityId(),
      name: 'History',
      description: ''
    });
    const url = '/api/v1/projects/' + project.id + '/sessions';
    w.denied.add('sessions.read');
    const sessionDenied = await w.app.inject(url);
    expect(sessionDenied.statusCode, sessionDenied.body).toBe(403);
    expect(sessionDenied.json().error.code).toBe('session_application_denied');
    w.denied.clear();
    w.denied.add('projects.read');
    const projectDenied = await w.app.inject(url);
    expect(projectDenied.statusCode, projectDenied.body).toBe(403);
    expect(projectDenied.json().error.code).toBe('project_application_denied');
  } finally {
    await w.close();
  }
});

it.each([403, 409, 503])(
  'keeps project application status %s and ignores foreign domains',
  (statusCode) => {
    const error = Object.assign(new Error('same public message'), {
      applicationCapability: 'projects.read',
      applicationPublicMessage: 'same public message',
      statusCode
    });
    expect(projectApplicationFailureOf(error)?.status).toBe(statusCode);
    error.applicationCapability = 'sessions.read';
    expect(projectApplicationFailureOf(error)).toBeNull();
  }
);

it.each([
  { code: 'sqlite_compare_and_swap_failed', revoked: true, denial: true },
  { code: 'sqlite_compare_and_swap_failed', revoked: false, denial: false },
  { code: 'sqlite_disk_full', revoked: true, denial: false }
] as const)(
  'keeps $code attribution with revoked=$revoked without replaying work',
  async ({ code, revoked, denial }) => {
    const original = new SqliteOwnerError(code);
    const denied = Object.assign(new Error('project permission revoked'), {
      applicationCapability: 'projects.git',
      applicationPublicMessage: '此项目权限已关闭。',
      statusCode: 403
    });
    let currentDenied = false;
    let executions = 0;
    const guard = projectApplicationGuardOf({
      async withApplicationPolicy(_source, _capability, task) {
        if (currentDenied) throw denied;
        return task();
      }
    });
    await expect(
      guard.withPermissions(
        { userId: newEntityId(), tenantId: newEntityId() },
        ['projects.git'],
        async () => {
          executions += 1;
          currentDenied = revoked;
          throw original;
        }
      )
    ).rejects.toBe(denial ? denied : original);
    expect(executions).toBe(1);
  }
);

it('checks a point-in-time permission once and rechecks a resource before returning it', async () => {
  const principal = { userId: newEntityId(), tenantId: newEntityId() };
  let allowed = true;
  let checks = 0;
  const guard = projectApplicationGuardOf({
    async withApplicationPolicy(source, capability, task) {
      expect(source).toBe(principal.userId);
      expect(capability).toBe('projects.files.read');
      checks++;
      if (!allowed) throw new Error('project permission revoked');
      return task();
    }
  });
  await guard.assertPermission!(principal, 'projects.files.read');
  expect(checks).toBe(1);
  await expect(
    guard.withPermissions(principal, ['projects.files.read'], async () => {
      allowed = false;
      return 'private bytes';
    })
  ).rejects.toThrow('project permission revoked');
  expect(checks).toBe(3);
});

it('preserves a resource write conflict when the project itself is still current', async () => {
  const w = await world();
  try {
    const project = await w.projects.create(w.actor, {
      name: 'Current project',
      description: '',
      commandKey: newEntityId()
    });
    await expect(
      w.projects.withActiveProject(w.actor, project.id, () =>
        w.db.transaction([{ sql: 'SELECT 1 WHERE 0', expectRows: 1 }])
      )
    ).rejects.toMatchObject({ code: 'sqlite_compare_and_swap_failed' });
  } finally {
    await w.close();
  }
});
