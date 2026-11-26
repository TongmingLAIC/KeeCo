import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, mkdir, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerExternalProjectRoutes } from '../apps/api/src/external-projects.js';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage/local';
import { ExternalProjectGrants } from '@keeco/plugins/external-agents';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
async function world() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'keeco-project-grants-')));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const data = join(root, 'data'),
    project = join(root, 'project');
  await mkdir(data);
  await mkdir(project);
  const db = await SqliteDatabase.open(join(data, 'test.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const grants = new ExternalProjectGrants(db, data);
  await grants.initialize();
  return { root, data, project, db, grants, account: owner.ownerId, session: newEntityId() };
}
it('restores only approved consent for the same session, owner, provider and directory identity', async () => {
  const w = await world();
  const legacy = await w.grants.propose(w.account, 'codex', w.project);
  await w.grants.decide(w.account, 'codex', legacy.id, true);
  const pending = await w.grants.propose(w.account, 'codex', w.project, w.session);
  expect(pending).toMatchObject({ state: 'pending', sessionId: w.session });
  expect(pending.id).not.toBe(legacy.id);
  await w.grants.decide(w.account, 'codex', pending.id, true);
  const reopened = new ExternalProjectGrants(w.db, w.data);
  expect(await reopened.propose(w.account, 'codex', w.project, w.session)).toMatchObject({
    id: pending.id,
    state: 'active',
    sessionId: w.session
  });
  for (const [account, provider, session] of [
    [newEntityId(), 'codex', w.session],
    [w.account, 'workbuddy', w.session],
    [w.account, 'codex', newEntityId()]
  ] as const) {
    expect(await reopened.propose(account, provider, w.project, session)).toMatchObject({
      state: 'pending'
    });
  }
  await reopened.decide(w.account, 'codex', pending.id, false);
  const afterRevoke = await reopened.propose(w.account, 'codex', w.project, w.session);
  expect(afterRevoke.state).toBe('pending');
  await reopened.decide(w.account, 'codex', afterRevoke.id, true);
  await rename(w.project, join(w.root, 'old-directory'));
  await mkdir(w.project);
  const replaced = await reopened.propose(w.account, 'codex', w.project, w.session);
  expect(replaced.state).toBe('pending');
  expect(replaced.id).not.toBe(afterRevoke.id);
});
it('requires a human decision, fences provider/account/session, and rechecks revocation', async () => {
  const w = await world();
  const g = await w.grants.propose(w.account, 'zcode', w.project);
  await expect(w.grants.resolve(w.account, 'zcode', g.id, w.session)).rejects.toThrow('revoked');
  await w.grants.decide(w.account, 'zcode', g.id, true);
  await expect(w.grants.resolve(newEntityId(), 'zcode', g.id, w.session)).rejects.toThrow(
    'unavailable'
  );
  await expect(w.grants.resolve(w.account, 'workbuddy', g.id, w.session)).rejects.toThrow(
    'unavailable'
  );
  const access = await w.grants.resolve(w.account, 'zcode', g.id, w.session);
  await expect(w.grants.resolve(w.account, 'zcode', g.id, newEntityId())).rejects.toThrow(
    'revoked'
  );
  await w.grants.decide(w.account, 'zcode', g.id, false);
  await expect(access.validate()).rejects.toThrow('revoked');
  await expect(w.grants.decide(w.account, 'zcode', g.id, true)).rejects.toThrow('expired');
});
it('rejects directory substitution after approval and protected roots', async () => {
  const w = await world();
  const protectedRoot = process.platform === 'darwin' ? '/Applications' : '/usr';
  for (const path of [homedir(), w.data, w.root, protectedRoot])
    await expect(w.grants.propose(w.account, 'workbuddy', path)).rejects.toThrow('denied');
  const g = await w.grants.propose(w.account, 'workbuddy', w.project);
  await w.grants.decide(w.account, 'workbuddy', g.id, true);
  const a = await w.grants.resolve(w.account, 'workbuddy', g.id, w.session);
  await rename(w.project, join(w.root, 'moved'));
  await mkdir(w.project);
  await expect(a.validate()).rejects.toThrow('changed');
});

it('proposes an imported session directory by owner reference, never a caller supplied path', async () => {
  const w = await world();
  let projectFolderReads = 0;
  const app = Fastify();
  cleanup.push(() => app.close());
  app.addHook('onRequest', async (request) => {
    request.localActor = {
      ownerId: w.account,
      userId: w.account,
      tenantId: w.account
    } as NonNullable<typeof request.localActor>;
  });
  registerExternalProjectRoutes(
    app,
    w.grants,
    async () => {
      throw new Error('picker_must_not_run');
    },
    {
      sources: async (actor, _kind, ids) =>
        actor.userId === w.account && ids[0] === w.session
          ? {
              [w.session]: {
                provider: 'codex',
                projectPath: w.project,
                sessionRef: 'external-reference',
                resumeSupported: true
              }
            }
          : {}
    },
    async () => {
      projectFolderReads += 1;
      return { path: w.project, validate: async () => {} };
    }
  );
  const choose = (body: object, provider = 'codex') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/external-agents/${provider}/projects/choose`,
      headers: { origin: 'http://localhost:80' },
      payload: body
    });
  expect((await choose({ sessionId: w.session, path: '/forged' })).statusCode).toBe(400);
  expect((await choose({ sessionId: newEntityId() })).statusCode).toBe(409);
  expect((await choose({ sessionId: w.session }, 'workbuddy')).statusCode).toBe(409);
  // Imported projects need not have a separately linked local folder. Their
  // presence must not override the trusted session's original directory.
  const projectId = newEntityId();
  expect((await choose({ sessionId: newEntityId(), projectId })).statusCode).toBe(409);
  expect((await choose({ sessionId: w.session, projectId }, 'workbuddy')).statusCode).toBe(409);
  let result = await choose({ sessionId: w.session, projectId });
  expect(projectFolderReads).toBe(0);
  expect(result.statusCode).toBe(200);
  expect(result.json().grant).toMatchObject({
    path: w.project,
    provider: 'codex',
    state: 'pending'
  });
  const approved = await app.inject({
    method: 'POST',
    url: `/api/v1/external-agents/codex/projects/${result.json().grant.id}/approve`,
    headers: { origin: 'http://localhost:80' },
    payload: {}
  });
  expect(approved.statusCode).toBe(200);
  expect((await choose({ sessionId: w.session, projectId })).json().grant).toMatchObject({
    id: result.json().grant.id,
    state: 'active',
    sessionId: w.session
  });
  await w.grants.decide(w.account, 'codex', result.json().grant.id, false);
  result = await choose({ sessionId: w.session, projectId });
  expect(result.json().grant.state).toBe('pending');
  // A deleted native cwd must be diagnosed as missing, not as an outdated host.
  await rm(w.project, { recursive: true });
  const missing = await choose({ sessionId: w.session, projectId });
  expect(missing.statusCode).toBe(409);
  expect(missing.json().error).toMatchObject({ code: 'project_directory_missing' });
  expect(missing.json().error.message).toContain('移动或删除');
  const approve = await app.inject({
    method: 'POST',
    url: `/api/v1/external-agents/codex/projects/${result.json().grant.id}/approve`,
    headers: { origin: 'http://localhost:80' },
    payload: {}
  });
  expect(approve.statusCode).toBe(409);
  expect(approve.json().error.code).toBe('project_directory_missing');
  expect((await w.grants.view(w.account, 'codex', result.json().grant.id)).state).toBe('pending');
});

it('proposes the saved project folder and follows replacement, without accepting a client path', async () => {
  const w = await world();
  const app = Fastify();
  cleanup.push(() => app.close());
  const projectId = newEntityId();
  let path: string | null = w.project;
  const replacement = join(w.root, 'replacement');
  await mkdir(replacement);
  app.addHook('onRequest', async (request) => {
    request.localActor = {
      ownerId: w.account,
      userId: w.account,
      tenantId: w.account
    } as NonNullable<typeof request.localActor>;
  });
  registerExternalProjectRoutes(
    app,
    w.grants,
    async () => {
      throw new Error('picker_must_not_run');
    },
    undefined,
    async (actor, id) => {
      if (actor.userId !== w.account || id !== projectId || !path)
        throw new Error('project_folder_unavailable');
      return { path, validate: async () => {} };
    },
    async (actor, id) => (actor.userId === w.account && id === w.session ? projectId : undefined)
  );
  const choose = (body: object) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/external-agents/codex/projects/choose',
      headers: { origin: 'http://localhost:80' },
      payload: body
    });
  const first = await choose({ projectId });
  expect(first.statusCode).toBe(200);
  const grant = first.json().grant;
  expect(grant).toMatchObject({ path: w.project, state: 'pending', projectId });
  const active = (id = projectId) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/external-agents/codex/projects/active?projectId=${id}`
    });
  expect((await active()).json().grant).toBeNull();
  await w.grants.decide(w.account, 'codex', grant.id, true);
  expect((await active()).json().grant).toMatchObject({ id: grant.id, state: 'active' });
  const activeInSession = (sessionId: string) =>
    app.inject({
      method: 'GET',
      url: `/api/v1/external-agents/codex/projects/active?sessionId=${sessionId}&projectId=${projectId}`
    });
  expect((await activeInSession(w.session)).json().grant).toMatchObject({ id: grant.id });
  expect((await activeInSession(newEntityId())).json().grant).toBeNull();
  const reopened = new ExternalProjectGrants(w.db, w.data);
  await reopened.initialize();
  expect((await choose({ projectId })).json().grant.id).toBe(grant.id);
  const access = await reopened.resolve(w.account, 'codex', grant.id, w.session, projectId);
  await expect(
    reopened.resolve(w.account, 'codex', grant.id, newEntityId(), projectId)
  ).resolves.toMatchObject({ path: w.project });
  await expect(
    reopened.resolve(w.account, 'codex', grant.id, w.session, newEntityId())
  ).rejects.toThrow('revoked');
  await reopened.decide(w.account, 'codex', grant.id, false);
  await expect(access.validate()).rejects.toThrow('revoked');
  expect((await active()).json().grant).toBeNull();
  path = replacement;
  expect((await choose({ projectId })).json().grant).toMatchObject({
    path: replacement,
    state: 'pending'
  });
  expect((await choose({ projectId, path: '/forged' })).statusCode).toBe(400);
  expect((await choose({ projectId: newEntityId() })).statusCode).toBe(409);
  path = null;
  expect((await choose({ projectId })).json().error.code).toBe('project_folder_unavailable');
});
