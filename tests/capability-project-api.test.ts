import Fastify from 'fastify';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { InMemoryRunStore, type ExecutionPrincipal, type RunRecord } from '@keeco/agent-runtime';
import type { ProjectContextSnapshot } from '@keeco/contracts';
import { NativeAgentTools, projectContextContributor } from '@keeco/execution-plane';
import { newEntityId } from '@keeco/ids';
import { toBundlePackageSupply } from '@keeco/imports';
import { compileProject, hasIsolation, projectTemplate } from '@keeco/developer';
import { canonicalSkillManifest, sha256Digest } from '@keeco/skills';
import { ProjectError, type ProjectActor } from '@keeco/session';
import { registerProjectRoutes } from '../apps/api/src/projects.js';
import {
  hasCapabilityTrial,
  trialForSession,
  verificationForSession,
  verifiedProjectCases
} from '../apps/api/src/capability-projects.js';
import { localProjectContextSource } from '../apps/api/src/local-project-context.js';
import workspace from '../packages/plugins/src/modules/project-files/contributions/personal.workspace.js';

async function fixture() {
  const path = await mkdtemp(join(tmpdir(), 'keeco-capability-api-'));
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    await rm(path, { recursive: true, force: true });
  });
  const owner = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
  const id = newEntityId();
  const sessionId = newEntityId();
  const denied = new Set<string>();
  let revision = 1;
  const binding = { projectId: id };
  const data = new Map<string, Buffer>();
  const assets = {
    skills: {
      getSkill: vi.fn(),
      getRevision: vi.fn(),
      listRevisions: async () => [],
      getAssetMeta: async (_tenantId: string, digest: string) => ({
        sizeBytes: data.get(digest)?.length
      })
    },
    plugins: { listRevisions: vi.fn() },
    artifacts: {
      findLiveByDigest: async (_tenantId: string, id: string) => ({
        id,
        sizeBytes: data.get(id)?.length
      }),
      open: vi.fn(async (_tenantId: string, id: string) => ({ stream: [data.get(id)!] }))
    }
  };
  const permission = async (_actor: ProjectActor, name: string) => {
    if (denied.has(name)) throw new ProjectError('project_denied', '拒绝');
  };
  const localFolders = {
    ownerId: async (actor: ProjectActor) => {
      if (actor.userId !== owner.userId) throw new ProjectError('project_denied', '拒绝');
      return owner.ownerId;
    },
    access: async (actor: ProjectActor, _project: string, name: string) => {
      await permission(actor, name);
      return { path, revision, validate: () => permission(actor, name) };
    },
    assertApplicationPermission: permission,
    sessionFolder: async () => null
  };
  const projects = {
    get: async () => ({
      id,
      name: 'my-tools',
      description: '',
      revision: 1,
      sessionCount: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      lifecycle: 'active' as const,
      localFolder: { path },
      folderRevision: revision
    }),
    sessionProjects: async () => ({ [sessionId]: binding.projectId }),
    withActiveProject: async (_actor: ProjectActor, _id: string, write: () => Promise<void>) =>
      write()
  };
  app.decorateRequest('localActor', null);
  app.addHook('preHandler', async (request) => {
    request.localActor = owner;
  });
  const policy = {
    async withPermissions<T>(actor: ProjectActor, required: string[], task: () => Promise<T>) {
      for (const name of required) await permission(actor, name);
      return task();
    }
  };
  let nextInputSeq = 2;
  registerProjectRoutes(app, {
    sessionApplication: policy,
    projectApplication: policy,
    localFolders,
    projects,
    capabilityAssets: assets,
    checkCapabilitySession: async (_actor: ProjectActor, ownerId: string, selected: string) =>
      ownerId === owner.ownerId && selected === sessionId ? { nextInputSeq } : null,
    workspaceFilesAvailable: () => true
  } as unknown as Parameters<typeof registerProjectRoutes>[1]);
  const post = (action: string, payload: object, origin = 'http://localhost') =>
    app.inject({
      method: 'POST',
      url: `/api/v1/projects/${id}/capability/${action}`,
      payload,
      headers: { host: 'localhost', origin }
    });
  const init = { name: 'my-tools' };
  const resolve = async (actor: ProjectActor, selected: string) =>
    trialForSession(actor, selected, localFolders);
  const context = projectContextContributor(
    localProjectContextSource({
      projects,
      files: { target: async () => ({ projectId: id, lifecycle: 'active' }) },
      materials: { list: async () => [] },
      trial: resolve
    })
  );
  const scope = { tenantId: owner.tenantId, workspaceId: newEntityId() };
  const principal: ExecutionPrincipal = {
    ...scope,
    subject: { kind: 'user', id: owner.userId },
    source: 'trusted-local',
    localOwnerAuthentication: {
      kind: 'local-owner',
      ownerId: owner.ownerId,
      deviceId: newEntityId(),
      proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: new Date().toISOString() }
    },
    delegatedBy: null
  };
  const instructions = async (selected: string) => {
    const value = await context.contribute({
      runId: newEntityId(),
      principal,
      scope,
      sessionId: selected
    });
    return (JSON.parse(value!) as ProjectContextSnapshot).files!.instructions;
  };
  const authorize = vi.fn(async () => true);
  const files = {
    snapshot: vi.fn(async () => ({
      version: 'code-tree-v2' as const,
      folderRevision: revision,
      digest: 'workspace',
      directories: [],
      files: [],
      excluded: []
    }))
  };
  const { commands } = workspace.value.create({
    service: () => undefined,
    authorize,
    trial: {
      active: (id: string, seq?: number) => hasCapabilityTrial(localFolders, id, seq),
      resolve,
      verification: (actor: ProjectActor, selected: string) =>
        verificationForSession(actor, selected, localFolders, () => files)
    }
  } as unknown as Parameters<typeof workspace.value.create>[0]);
  const tool = commands.find((command) => command.id === 'project.capability.run')!;
  const runFor = (sessionId: string, answeringInputSeq?: number) =>
    ({
      id: newEntityId(),
      executionKind: 'harness',
      tenantId: scope.tenantId,
      binding: { principal },
      workspaceId: scope.workspaceId,
      input: { principal, sessionContext: { sessionId, answeringInputSeq } }
    }) as RunRecord;
  const active = runFor(sessionId, nextInputSeq);
  const otherId = newEntityId();
  const other = runFor(otherId, nextInputSeq);
  const dispatch = { callId: newEntityId() };
  const verify = commands.find((command) => command.id === 'project.capability.verify')!;
  const native = new NativeAgentTools({ store: new InMemoryRunStore(), contributions: commands });
  const discover = (run = active) => native.filterDiscoverable(run, [verify.id, tool.id]);
  return {
    assets,
    data,
    owner,
    id,
    sessionId,
    path,
    localFolders,
    files,
    post,
    denied,
    init,
    tool,
    authorize,
    instructions,
    active,
    other,
    otherId,
    dispatch,
    runFor,
    advance: () => ++nextInputSeq,
    verify,
    discover,
    binding,
    rebind: () => revision++
  };
}

it('scopes project runs, stored cases and revocable trials to the chosen local folder', async () => {
  const {
    owner,
    sessionId,
    path,
    localFolders,
    post,
    denied,
    init,
    tool,
    authorize,
    instructions,
    active,
    other,
    otherId,
    dispatch,
    runFor,
    advance,
    discover,
    rebind
  } = await fixture();
  expect((await post('init', init, 'https://example.com')).statusCode).toBe(403);
  denied.add('projects.files.write');
  expect((await post('init', init)).statusCode).toBe(403);
  denied.clear();
  const created = await post('init', init);
  expect(created.statusCode, created.body).toBe(200);
  expect(created.json()).toMatchObject({ ok: true, project: { name: init.name } });
  expect((await post('init', init)).statusCode).not.toBe(200);
  expect((await post('check', { path: '/' })).statusCode).toBe(400);
  const operation = 'my-tools.hello';
  const input = { name: '开发者' };
  denied.add('projects.execute');
  expect((await post('run', { operation, input })).statusCode).toBe(403);
  denied.clear();
  if (!hasIsolation()) {
    expect((await post('run', { operation, input })).statusCode).toBe(503);
    return;
  }
  const { run } = (await post('run', { operation, input })).json();
  expect(run).toMatchObject({ ok: true, output: { message: '你好，开发者' } });
  const name = '试用问候';
  expect((await post('save', { runId: run.id, name })).statusCode).toBe(200);
  expect((await post('test', { name })).json()).toMatchObject({ results: [{ name, ok: true }] });
  const activate = () => post('trial', { sessionId, enabled: true });
  expect((await post('trial', { sessionId: newEntityId(), enabled: true })).statusCode).toBe(403);
  expect((await activate()).statusCode).toBe(200);
  const current = () => trialForSession(owner, sessionId, localFolders);
  expect(hasCapabilityTrial(localFolders, sessionId, 2)).toBe(true);
  expect(
    await trialForSession({ ...owner, userId: newEntityId() }, sessionId, localFolders)
  ).toBeNull();
  const trial = (await current())!;
  const call = (run = active) => tool.run({ operation, input }, run, undefined, dispatch);
  expect(tool.availableForRun!(runFor(sessionId))).toBe(false);
  expect(tool.availableForRun!(runFor(sessionId, 1))).toBe(false);
  const guide = await instructions(sessionId);
  expect(guide).toContain(tool.id);
  expect(guide).not.toContain('trialId');
  expect(guide).toContain(operation);
  expect(await instructions(otherId)).not.toContain(tool.id);
  expect(tool.availableForRun!(active)).toBe(true);
  expect(tool.availableForRun!(other)).toBe(false);
  expect(await discover()).toContain(tool.id);
  expect(await discover(other)).not.toContain(tool.id);
  await expect(call(other)).rejects.toThrow('project_trial_unavailable');
  authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(call()).rejects.toThrow('project_trial_authorization_revoked');
  expect(authorize).toHaveBeenCalledWith(
    active.id,
    tool.id,
    { operation, input },
    { sessionId, ...dispatch }
  );
  await expect(call()).resolves.toEqual({
    operation,
    output: { message: '你好，开发者' }
  });
  expect(authorize).toHaveBeenLastCalledWith(
    active.id,
    tool.id,
    { operation, input },
    { sessionId, ...dispatch, workspace: { rootId: trial.projectId, revision: 1 } }
  );
  expect((await post('check', {})).json().recent[0]).toMatchObject({ sessionId, operation });
  authorize.mockImplementationOnce(async () => {
    advance();
    await activate();
    return true;
  });
  await expect(call()).rejects.toThrow('project_trial_changed');
  await expect(call()).rejects.toThrow('project_trial_unavailable');
  const renewed = runFor(sessionId, 3);
  expect(tool.availableForRun!(renewed)).toBe(true);
  await expect(trial.invoke(operation, input)).rejects.toThrow();
  denied.add('projects.execute');
  expect(await current()).toBeNull();
  denied.clear();
  expect((await post('trial', { sessionId, enabled: false })).statusCode).toBe(200);
  expect(tool.availableForRun!(active)).toBe(false);
  expect(await instructions(sessionId)).not.toContain(tool.id);
  await expect(call(renewed)).rejects.toThrow('project_trial_unavailable');
  await activate();
  const last = runFor(sessionId, 3);
  await writeFile(join(path, 'index.ts'), 'export default {};');
  await expect(call(last)).rejects.toThrow('project_trial_changed');
  expect(await current()).toBeNull();
  expect(await instructions(sessionId)).not.toContain(tool.id);
  expect(hasCapabilityTrial(localFolders, sessionId, 2)).toBe(false);
  rebind();
  expect((await post('check', {})).json().recent).toEqual([]);
});

it.each([true, false])(
  'converts only the current authored skill and keeps attached bytes (attachments=%s)',
  async (attached) => {
    const { owner, assets, data, path, post } = await fixture();
    const source = { kind: 'skill', id: newEntityId(), revisionId: newEntityId() };
    const init = () => post('init', { name: 'writer', source });
    const { userId, tenantId } = owner;
    const skill = {
      tenantId,
      id: source.id,
      createdBy: userId,
      name: '写作',
      description: '按范例写作',
      status: 'active',
      latestRevisionId: source.revisionId
    };
    const document = '---\nname: 每周简报\ndescription: 按范例写作\n---\n见[范例](examples/a.md)。';
    const attachment = '第一行\r\n第二行\n';
    const files = [
      ['SKILL.md', document],
      ['examples/a.md', attachment]
    ] as const;
    const manifest = canonicalSkillManifest({
      name: skill.name,
      description: skill.description,
      operations: ['execute'],
      inputSchemaDigest: sha256Digest('{}'),
      outputSchemaDigest: sha256Digest('{}'),
      ...(attached
        ? {
            entry: 'SKILL.md',
            assets: files.map(([path, text]) => {
              const contentDigest = sha256Digest(text);
              data.set(contentDigest, Buffer.from(text));
              return {
                path,
                kind: path === 'SKILL.md' ? ('instruction' as const) : ('reference' as const),
                mediaType: 'text/markdown',
                contentDigest,
                sizeBytes: Buffer.byteLength(text)
              };
            })
          }
        : { instructionTemplate: '按用户提供的材料写作。' })
    });
    const revision = {
      tenantId,
      id: source.revisionId,
      skillId: source.id,
      status: 'ready',
      createdBy: userId,
      manifest: manifest.manifest,
      manifestDigest: manifest.digest
    };
    assets.skills.getSkill
      .mockResolvedValue(skill)
      .mockResolvedValueOnce({ ...skill, createdBy: newEntityId() })
      .mockResolvedValueOnce({ ...skill, latestRevisionId: newEntityId() });
    assets.skills.getRevision
      .mockResolvedValue(revision)
      .mockResolvedValueOnce({ ...revision, revoked: true });
    expect((await init()).statusCode).toBe(403);
    expect((await init()).statusCode).toBe(409);
    expect((await init()).statusCode).toBe(409);
    if (attached) {
      const invalid = structuredClone(revision);
      invalid.manifest.assets![0]!.path = '../keeco.yaml';
      assets.skills.getRevision.mockResolvedValueOnce(invalid);
      expect((await init()).statusCode).toBe(409);
    }
    expect(assets.artifacts.open).not.toHaveBeenCalled();
    expect(await readdir(path)).toEqual([]);
    const response = await init();
    expect(response.statusCode, response.body).toBe(200);
    const name = attached ? '每周简报' : 'writer';
    expect(response.json()).toMatchObject({
      ok: true,
      project: { name: 'writer', skills: [{ name }] }
    });
    const entry = await readFile(join(path, 'skills', name, 'SKILL.md'), 'utf8');
    if (attached) {
      expect(entry).toBe(document);
      expect(await readFile(join(path, 'skills', name, 'examples/a.md'), 'utf8')).toBe(attachment);
    } else expect(entry).toContain('按用户提供的材料写作。');
  }
);

it.each([true, false])(
  'copies the verified local plugin revision byte for byte (manifest=%s)',
  async (hasManifest) => {
    const { data, owner, assets, post, path } = await fixture();
    const source = { kind: 'plugin', id: newEntityId() };
    const init = () => post('init', { name: 'new-folder', source });
    const { supply: compiled } = compileProject(projectTemplate({ name: 'original' })).project!;
    const supply = hasManifest
      ? compiled
      : toBundlePackageSupply(compiled.files.filter((file) => file.path !== 'keeco.yaml'));
    const revision = {
      ...supply,
      tenantId: owner.tenantId,
      packageId: source.id,
      owner: { kind: 'local-owner', id: owner.ownerId },
      acquisition: { channel: 'authored' },
      assets: supply.files.map(({ path, content, digest }) => {
        const artifactId = newEntityId();
        data.set(artifactId, Buffer.from(content));
        return { path, digest, artifactId, sizeBytes: content.byteLength };
      })
    };
    assets.plugins.listRevisions
      .mockResolvedValue([revision])
      .mockResolvedValueOnce([{ ...revision, owner: { kind: 'local-owner', id: newEntityId() } }])
      .mockResolvedValueOnce([{ ...revision, acquisition: { channel: 'local' } }]);
    expect((await init()).statusCode).toBe(403);
    expect((await init()).statusCode).toBe(403);
    expect(assets.artifacts.open).not.toHaveBeenCalled();
    assets.artifacts.open.mockResolvedValueOnce({ stream: [Buffer.from('changed')] });
    expect((await init()).statusCode).toBe(409);
    expect(await readdir(path)).toEqual([]);
    const hidden = join(path, '.keep');
    await writeFile(hidden, 'kept');
    expect((await init()).statusCode).toBe(409);
    expect(await readdir(path)).toEqual(['.keep']);
    await rm(hidden);
    const response = await init();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      ok: true,
      project: {
        name: hasManifest ? 'original' : 'new-folder',
        operations: [{ id: 'original.hello' }]
      }
    });
    for (const file of supply.files)
      expect(await readFile(join(path, file.path))).toEqual(Buffer.from(file.content));
    expect((await init()).statusCode).toBe(409);
  }
);

it.skipIf(!hasIsolation())(
  'binds complete offline case receipts to the current run, authorized project and exact inputs',
  async () => {
    const {
      active,
      other,
      sessionId,
      localFolders,
      files,
      id,
      verify,
      post,
      init,
      path,
      denied,
      rebind
    } = await fixture();
    expect((await post('init', init)).statusCode).toBe(200);
    const args = { mode: 'test' };
    const callId = newEntityId();
    const value = await verify.run(args, active, undefined, { callId });
    expect(value).toMatchObject({ ok: true, cases: 2, verification: { revision: 1 } });
    const success = {
      tool: verify.id,
      arguments: args,
      callId: 'tool:' + callId,
      value,
      recordedAt: new Date()
    };
    const listNativeToolResults = vi.fn(async (runId: string) =>
      runId === active.id ? [success] : []
    );
    const revalidateSessionRun = vi.fn(async () => ({ ok: true as const }));
    const assertCall = vi.fn(async () => ({}) as never);
    const check = (run = active) =>
      verifiedProjectCases(run, id, {
        folders: localFolders,
        files,
        runs: { listNativeToolResults, revalidateSessionRun },
        permissions: { assertCall }
      });
    expect(await check()).toBe(true);
    expect(listNativeToolResults).toHaveBeenCalledWith(active.id, [verify.id]);
    expect(revalidateSessionRun).toHaveBeenCalledWith(active.id, sessionId);
    expect(assertCall).toHaveBeenCalledWith(active, verify.id, args, callId, undefined, {
      rootId: id,
      revision: 1
    });
    expect(await check(other)).toBe(false);
    const partial = { ...success, arguments: { mode: 'test', caseName: '按名字问候' } };
    listNativeToolResults.mockResolvedValueOnce([partial]);
    expect(await check()).toBe(false);
    listNativeToolResults.mockResolvedValueOnce([{ ...success, value: { ...value, ok: false } }]);
    expect(await check()).toBe(false);
    listNativeToolResults.mockResolvedValueOnce([
      { ...success, value: { ...value, nextOffset: 2, cases: 3 } }
    ]);
    expect(await check()).toBe(false);
    assertCall.mockRejectedValueOnce(new Error('revoked'));
    expect(await check()).toBe(false);
    denied.add('projects.execute');
    expect(await check()).toBe(false);
    denied.clear();
    files.snapshot.mockResolvedValueOnce({ ...(await files.snapshot()), digest: 'changed' });
    expect(await check()).toBe(false);
    const fixturePath = join(path, 'tests', 'example.txt');
    await writeFile(fixturePath, 'changed');
    expect(await check()).toBe(false);
    await rm(fixturePath);
    expect(await check()).toBe(true);
    rebind();
    expect(await check()).toBe(false);
  }
);

it('only verifies an authorized local capability project in its direct conversation', async () => {
  const {
    owner,
    id,
    sessionId,
    path,
    localFolders,
    post,
    denied,
    init,
    authorize,
    active,
    other,
    dispatch,
    verify,
    discover,
    binding
  } = await fixture();
  const available = async (run = active) => (await discover(run)).has(verify.id);
  const call = (args: Record<string, unknown>, run = active) =>
    verify.run(args, run, undefined, dispatch);
  const check = { mode: 'check' };
  expect(await available()).toBe(false);
  expect((await post('init', init)).statusCode).toBe(200);
  expect(await available()).toBe(true);
  expect(await available(other)).toBe(false);
  expect(await available({ ...active, parentRunId: newEntityId() })).toBe(false);
  const automatic = {
    ...active,
    input: {
      ...active.input,
      principal: { ...active.input.principal!, source: 'automation' as const }
    }
  };
  expect(await available(automatic)).toBe(false);
  await expect(call(check, automatic)).rejects.toThrow('project_verification_unavailable');
  await expect(call({ ...check, projectId: newEntityId() })).rejects.toThrow();
  for (const permission of ['projects.files.read', 'projects.execute', 'sessions.manage']) {
    denied.add(permission);
    expect(await available()).toBe(false);
    await expect(call(check)).rejects.toThrow('project_verification_unavailable');
    denied.clear();
  }
  authorize.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(call(check)).rejects.toThrow('project_verification_authorization_revoked');
  await expect(call(check)).resolves.toMatchObject({
    ok: true,
    operations: 1,
    cases: 2,
    problems: []
  });
  expect(authorize).toHaveBeenCalledWith(active.id, verify.id, check, {
    sessionId,
    ...dispatch,
    workspace: { rootId: id, revision: 1 }
  });
  if (hasIsolation()) {
    await expect(call({ mode: 'test' })).resolves.toMatchObject({
      ok: true,
      results: [{ ok: true }, { ok: true }]
    });
    expect((await post('check', {})).json().recent[0]).toMatchObject({
      sessionId,
      operation: 'my-tools.hello'
    });
    const manifest = join(path, 'keeco.yaml');
    await writeFile(
      manifest,
      (await readFile(manifest, 'utf8')).replace(
        'network: []',
        'network: [https://example.invalid]'
      )
    );
    await writeFile(
      join(path, 'index.ts'),
      "export default {kernel:true,name:'my-tools',inject:['tools'],apply(ctx){ctx.tools.bind('my-tools.hello',async()=>{await fetch('https://example.invalid'); return {message:'wrong'};});}};"
    );
    const result = await call({ mode: 'test', caseName: '按名字问候' });
    expect(result).toMatchObject({
      ok: false,
      results: [{ ok: false, name: '按名字问候', reason: expect.stringContaining('没有录制') }]
    });
  }
  await writeFile(join(path, 'keeco.yaml'), '{{');
  await expect(call(check)).resolves.toMatchObject({
    ok: false,
    problems: [{ path: 'keeco.yaml' }]
  });
  const verifyBound = await verificationForSession(owner, sessionId, localFolders);
  binding.projectId = newEntityId();
  await expect(verifyBound!({ mode: 'check' }, async () => undefined)).rejects.toThrow();
});
