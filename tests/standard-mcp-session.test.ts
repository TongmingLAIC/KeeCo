import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { MCP_SCHEMA, importManifestPackage } from '@keeco/imports';
import { installedSkillId, lookupInstalledSkill } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { skillAuthorityOf } from '@keeco/execution-plane';
import { openSqliteStandardPluginStore } from '@keeco/plugin-platform';
import { SqliteDatabase } from '@keeco/storage/local';
import { createLocalSkillServices } from '../apps/api/src/local-skills.js';
import { installedSkillCatalog } from '../apps/api/src/installed-skill-catalog.js';
import { registerStandardPluginRoutes } from '../apps/api/src/standard-plugin-import.js';
import { customMcpSupply } from '../apps/api/src/custom-mcp-connector.js';
import { bindingOf, makeAuthority } from './execution-binding/fixtures.js';
import {
  buildExecutionBinding,
  createPluginTarget,
  executionValueDigest,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { createMcpPluginExecutorResolver } from '@keeco/protocol-mcp';
import { openComposition } from '@keeco/plugins';
import { Context } from '@keeco/cordis';
import { SessionPluginContextCache } from '../apps/api/src/session-plugin-context.js';
import { localMcpRecovery } from '../apps/api/src/local-standard-plugins.js';
import { StandardMcpSession } from '../apps/api/src/standard-mcp-session.js';
import { cordisSessionItems } from '../apps/api/src/cordis-plugin-views.js';
import { readySessionSelections } from '../apps/api/src/session-catalog.js';
import { resolveSessionPluginComposition } from '../apps/api/src/cordis-session-binding.js';
import {
  activate,
  actor,
  principal,
  approveConnection,
  COMPONENT_ID,
  harness,
  installPackage,
  invocationFor,
  loopbackPeer
} from './fixtures/mcp-installed/helpers.js';
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('keeps the configured MCP name and ready operations in the default session catalog', async () => {
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const h = harness();
  cleanup.push(() => h.owner.close());
  const serviceName = 'Team Archive';
  const { supply, packageKey } = customMcpSupply(actor, {
    idempotencyKey: 'team-archive',
    mcpServers: { [serviceName]: { type: 'streamable-http', url: peer.url } }
  });
  const { row, revision } = await installPackage(h, supply, { install: packageKey + ':install' });
  await approveConnection(h, row, revision, peer.url, { componentId: 'mcp:service' });
  await h.service.enable(actor, row.id, row.controlVersion);
  const target = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]);
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    target,
    principal.workspaceId
  );
  const docs = await session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId }, true);
  expect(cordisSessionItems(docs)).toMatchObject([
    { name: serviceName, packageKey, selectable: true, at: false }
  ]);
  expect(readySessionSelections(docs)).toMatchObject([
    { installationId: row.id, operations: expect.arrayContaining(['mcp:service#echo']) }
  ]);
});

it('allows approved MCP calls and model reads while refusing direct selection of the packaged skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-manifest-session-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'test.sqlite'));
  cleanup.push(() => db.close());
  await db.query(
    'CREATE TABLE agent_runs(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,status TEXT NOT NULL,binding TEXT)'
  );
  const platformStore = await openSqliteStandardPluginStore(db, async (id) => ({
    kind: 'enterprise',
    id
  }));
  const h = harness({ platformStore });
  cleanup.push(() => h.owner.close());
  const skills = await createLocalSkillServices(db, h.artifacts);
  h.owners['agent-skill'] = skills.owner;
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const app = Fastify();
  registerStandardPluginRoutes(app, {
    service: h.service,
    resolveActor: () => actor,
    documents: h.artifacts
  });
  cleanup.push(() => app.close());

  const instruction = 'Return the value using the approved echo tool.';
  const files = Object.entries({
    'keeco.yaml': [
      'kind: Plugin\nmetadata: { name: echo-kit, icon: icon.svg }\nspec: { at: true, contains: { skills: [echo-guide], mcps: [remote] } }',
      'kind: Skill\nmetadata: { name: echo-guide, icon: guide.svg }\nspec: { path: guide/SKILL.md }',
      'kind: Mcp\nmetadata: { name: remote }\nspec: { path: servers/echo.json }'
    ]
      .map((doc) => 'apiVersion: keeco.dev/v1alpha1\n' + doc)
      .join('\n---\n'),
    'guide/SKILL.md': '---\nname: echo-guide\ndescription: Echo guide\n---\n' + instruction,
    'guide/references/input.md': 'Use a string value.',
    'servers/echo.json': JSON.stringify({
      $schema: MCP_SCHEMA,
      mcpServers: { remote: { type: 'streamable-http', url: peer.url } }
    }),
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'guide.svg': '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>'
  }).map(([path, content]) => ({ path, content: Buffer.from(content) }));
  const { supply } = importManifestPackage(files);
  expect(importManifestPackage(supply.files).supply.digest).toBe(supply.digest);
  const changed = supply.files.map((f) =>
    f.path === 'skills/echo-guide/references/input.md'
      ? { ...f, content: Buffer.from('different') }
      : f
  );
  expect(() => importManifestPackage(changed)).toThrow('skills/echo-guide/references/input.md');
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/standard-plugins/imports',
    payload: {
      idempotencyKey: 'manifest-echo',
      files: files.map(({ path, content }) => ({ path, contentBase64: content.toString('base64') }))
    }
  });
  expect(response.statusCode, response.body).toBe(200);
  const { revision } = response.json();
  expect(revision.digest).toBe(supply.digest);
  const row = await h.service.install(actor, {
    packageId: revision.packageId,
    idempotencyKey: 'echo-install',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  await approveConnection(h, row, revision, peer.url);
  const active = await h.service.enable(actor, row.id, row.controlVersion);
  const current = { tenantId: actor.tenantId, userId: actor.subjectId };
  const catalog = () =>
    installedSkillCatalog(
      {
        standard: h.service,
        service: skills.service,
        workspaceId: principal.workspaceId,
        standardSkillPublication: (tenantId, key) => skills.owner.publicationOf(tenantId, key)
      },
      current,
      null,
      true
    );
  const available = await catalog();
  expect(() => lookupInstalledSkill(available, 'echo-guide', 'user')).toThrow(
    'skill_selection_unavailable'
  );
  const entry = lookupInstalledSkill(available, 'echo-guide', 'model')!;
  expect(entry.icon).toContain(
    revision.assets.find((f: { path: string }) => f.path === 'guide.svg').artifactId
  );
  const thumbnail = await app.inject(entry.icon!);
  expect(thumbnail.statusCode).toBe(200);
  expect(thumbnail.headers['content-type']).toContain('image/svg+xml');
  expect(thumbnail.rawPayload).toEqual(files.find((f) => f.path === 'guide.svg')!.content);
  const documentId = revision.assets.find(
    (f: { path: string }) => f.path === 'keeco.yaml'
  ).artifactId;
  expect(
    (
      await app.inject(
        '/api/v1/standard-plugins/packages/' + revision.packageId + '/icons/' + documentId
      )
    ).statusCode
  ).toBe(404);
  const target = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]);
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    target,
    principal.workspaceId
  );
  const [doc] = await session.catalog(current);
  expect(doc?.at).toBe(true);
  expect(doc!.product.icon).toContain(
    revision.assets.find((f: { path: string }) => f.path === 'icon.svg').artifactId
  );
  expect(doc!.sessionExecution!.selection.operations).toContain(COMPONENT_ID + '#echo');
  const selection = { ...doc!.sessionExecution!.selection, operations: [COMPONENT_ID + '#echo'] };
  const scope = { tenantId: actor.tenantId, workspaceId: principal.workspaceId };
  const user: ExecutionPrincipal = {
    ...scope,
    subject: { kind: 'user', id: actor.subjectId },
    source: 'http-session',
    delegatedBy: null
  };
  const fixture = makeAuthority({
    deps: () => ({
      scope,
      skills: skillAuthorityOf(skills.service, undefined, h.service),
      sessionPlugins: async () => session.compose(user, selection)
    })
  });
  fixture.state.accounts.set(actor.subjectId, 'active');
  const request = {
    principal: user,
    scope,
    agent: null,
    existing: null,
    submission: { idempotencyKey: 'ask-echo', prompt: 'Echo the selected value.' }
  };
  const guide = {
    kind: 'skill' as const,
    id: installedSkillId(entry),
    skills: entry.versions[0]!.selections
  };
  const withPlugin = { ...request, plugins: [selection] };
  expect(
    await fixture.authority.resolveForSubmission({ ...withPlugin, skills: guide.skills })
  ).toMatchObject({ ok: false, reason: 'skill_selection_unauthorized' });
  const modelBinding = buildExecutionBinding({
    ...bindingOf(await fixture.authority.resolveForSubmission(request)),
    catalogCandidates: [{ kind: guide.kind, id: guide.id, digest: executionValueDigest(guide) }]
  });
  const readGuide = () =>
    fixture.authority.catalogInstructionsFor(modelBinding, guide, { runId: newEntityId() });
  expect(await readGuide()).toMatchObject({
    ok: true,
    instructions: [{ text: expect.stringContaining(instruction) }]
  });
  const readReference = (path: string) =>
    fixture.authority.catalogReferenceFor(modelBinding, guide, guide.skills[0]!.revisionId, path, {
      runId: newEntityId()
    });
  expect(await readReference('references/input.md')).toMatchObject({
    ok: true,
    path: 'references/input.md',
    text: 'Use a string value.',
    sourceTrust: 'external'
  });
  await expect(readReference('references/missing.md')).rejects.toThrow();
  const bound = bindingOf(await fixture.authority.resolveForSubmission(withPlugin));
  expect(bound.tools).toMatchObject([
    { operations: ['echo'], plugin: { installationId: row.id, packageDigest: revision.digest } }
  ]);
  const invocation = { ...invocationFor(active, revision), tool: bound.tools[0]! };
  expect(
    (await h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'manifest' })).record.state
  ).toBe('succeeded');
  expect(peer.calls).toEqual([{ name: 'echo', arguments: { value: 'manifest' } }]);
  await h.service.disable(actor, row.id, active.controlVersion);
  expect((await session.catalog(current))[0]?.sessionExecution).toBeUndefined();
  const disabledCatalog = await catalog();
  expect(() => lookupInstalledSkill(disabledCatalog, 'echo-guide', 'model')).toThrow(
    'skill_selection_unavailable'
  );
  expect(await readGuide()).toMatchObject({ ok: false });
  expect(await readReference('references/input.md')).toMatchObject({ ok: false });
  await expect(
    h.owner.call(
      { ...invocation, callId: 'stale-call', attemptId: 'att_stale0000001' },
      COMPONENT_ID,
      'echo',
      { value: 'stale' }
    )
  ).rejects.toThrow();
  expect(peer.calls).toHaveLength(1);
});
it('distinguishes two installation scopes and rejects ambiguous concurrent selection without treating MCP as a native module', async () => {
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const h = harness();
  cleanup.push(() => h.owner.close());
  const first = await activate(h, peer);
  const installed = await h.service.install(actor, {
    packageId: first.revision.packageId,
    idempotencyKey: 'second-scope',
    scopeKind: 'user',
    scopeId: actor.subjectId
  });
  await approveConnection(h, installed, first.revision, peer.url);
  const second = await h.service.enable(actor, installed.id, installed.controlVersion);
  const target = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]);
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    target,
    principal.workspaceId
  );
  const read = () => session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId });
  const documents = await read();
  const items = cordisSessionItems(documents);
  expect(new Set(items.map((row) => row.id)).size).toBe(2);
  expect(new Set(items.map((row) => row.installationHandle)).size).toBe(2);
  expect(items.every((row) => row.selection && !('cordis' in row.selection))).toBe(true);
  const user: ExecutionPrincipal = {
    tenantId: actor.tenantId,
    workspaceId: principal.workspaceId,
    subject: { kind: 'user', id: actor.subjectId },
    source: 'http-session',
    delegatedBy: null
  };
  const authorization = vi.spyOn(h.service, 'authorizeComponent');
  const policyCalls = h.policyCalls.length;
  const metadata = await session.catalog(currentActor(), true);
  function currentActor() {
    return { tenantId: actor.tenantId, userId: actor.subjectId };
  }
  expect(metadata).toEqual(documents);
  const other = await session.catalog({ tenantId: actor.tenantId, userId: 'other-user' }, true);
  expect(
    other.every((row) => !row.sessionExecution && row.sessionInstallation?.scopeKind === 'tenant')
  ).toBe(true);
  const described = await session.compose(user, metadata[0]!.sessionExecution!.selection, true);
  expect(described).toHaveLength(1);
  expect(authorization).not.toHaveBeenCalled();
  expect(h.policyCalls.length).toBe(policyCalls);
  await session.compose(user, metadata[0]!.sessionExecution!.selection);
  expect(authorization).toHaveBeenCalled();
  authorization.mockRestore();
  // Cached facts cannot authorize a later use after the live policy is withdrawn.
  h.mcpPermission.allowed = false;
  expect(await session.compose(user, metadata[0]!.sessionExecution!.selection, true)).toEqual(
    described
  );
  await expect(session.compose(user, metadata[0]!.sessionExecution!.selection)).rejects.toThrow(
    'MCP selected tool unavailable'
  );
  h.mcpPermission.allowed = true;
  const selections = documents.map((document) => document.sessionExecution!.selection);
  expect(readySessionSelections(documents)).toEqual([]);
  for (const selection of selections)
    expect(await session.compose(user, selection)).toHaveLength(1);
  const application = openComposition(new Context(), []);
  cleanup.push(() => application.dispose());
  const selection = selections.find(
    (item) => 'installationId' in item && item.installationId === first.row.id
  )!;
  const { tools } = await resolveSessionPluginComposition(
    null,
    [target],
    user,
    [{ ...selection, operations: [`${COMPONENT_ID}#echo`] }],
    read,
    application,
    session
  );
  expect(tools).toMatchObject([{ operations: ['echo'] }]);
  const invocation = { ...invocationFor(first.row, first.revision), tool: tools[0]! };
  await expect(h.owner.call(invocation, COMPONENT_ID, 'whoami', {})).rejects.toMatchObject({
    code: 'tool_not_approved'
  });
  expect(peer.calls).toEqual([]);
  expect(
    (await h.owner.call(invocation, COMPONENT_ID, 'echo', { value: 'selected' })).record.state
  ).toBe('succeeded');
  expect(peer.calls).toHaveLength(1);
  await expect(
    resolveSessionPluginComposition(null, [target], user, selections, read, application, session)
  ).rejects.toThrow('多个安装');
  await h.service.disable(actor, second.id, second.controlVersion);
  const remainingDocuments = await read();
  expect(readySessionSelections(remainingDocuments)).toMatchObject([
    { installationId: first.row.id }
  ]);
  const after = cordisSessionItems(remainingDocuments);
  expect(after.find((row) => row.installationHandle === second.id)?.selection).toBeUndefined();
  expect(after.find((row) => row.installationHandle === first.row.id)?.selection).toBeDefined();
});

it('waits for the first local takeover scan before sealing the session defaults', async () => {
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const previous = harness();
  cleanup.push(() => previous.owner.close());
  const { row } = await activate(previous, peer);
  const api = harness({
    installedStore: previous.installedStore,
    platformStore: previous.platformStore,
    artifacts: previous.artifacts,
    secrets: previous.secrets,
    intents: previous.intents
  });
  cleanup.push(() => api.owner.close());
  const original = await previous.installedStore.transact(
    actor.tenantId,
    (state) => state.bindings[0]!
  );
  await previous.owner.close();
  // Model the durable row a crash leaves behind, without two live transports.
  const deadline = Date.now() + 2_000;
  await previous.installedStore.transact(actor.tenantId, (state) => {
    state.bindings[0] = { ...original, ownerLeaseUntil: new Date(deadline).toISOString() };
  });
  const recovery = await localMcpRecovery(api.owner, api.installedStore, {
    tenantId: actor.tenantId,
    userId: actor.subjectId,
    ownerId: newEntityId()
  });
  const session = new StandardMcpSession(
    api.service,
    api.owner,
    api.installedStore,
    createPluginTarget([], undefined, [createMcpPluginExecutorResolver(api.owner)]),
    principal.workspaceId,
    undefined,
    () => recovery.ready
  );
  expect((await recovery.scan()).resumed).toEqual([]);
  const catalog = session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId }, true);
  expect(
    await Promise.race([
      catalog.then(() => 'returned'),
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 10))
    ])
  ).toBe('waiting');
  expect(api.owner.readyComponents()).toHaveLength(0);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(deadline + 1);
  try {
    await api.installedStore.transact(actor.tenantId, (state) => {
      state.bindings[0]!.ownerLeaseUntil = new Date(deadline - 2_001).toISOString();
    });
    expect((await recovery.scan()).resumed).toHaveLength(1);
    expect(readySessionSelections(await catalog)).toMatchObject([
      { installationId: row.id, operations: expect.arrayContaining([COMPONENT_ID + '#echo']) }
    ]);
  } finally {
    clock.mockRestore();
  }
});

it('discovers a foreign owner through durable facts, keeps dispatch local, and confirms remote shutdown after disable', async () => {
  const { openSqliteInstalledMcpStore } = await import('@keeco/protocol-mcp');
  const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-two-owners-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const installedStore = await openSqliteInstalledMcpStore(db);
  const h = harness({
    installedStore,
    ownerLeaseTtlMs: 5000,
    ownerLeaseRenewMs: 50,
    limits: { closeTimeoutMs: 1000 }
  });
  cleanup.push(() => h.owner.close());
  const active = await activate(h, peer);
  const api = harness({
    installedStore,
    platformStore: h.platformStore,
    artifacts: h.artifacts,
    secrets: h.secrets,
    intents: h.intents,
    ownerLeaseTtlMs: 5000,
    ownerLeaseRenewMs: 50,
    limits: { closeTimeoutMs: 1000 }
  });
  cleanup.push(() => api.owner.close());
  const target = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(api.owner)]);
  const session = new StandardMcpSession(
    api.service,
    api.owner,
    installedStore,
    target,
    principal.workspaceId
  );
  expect(api.owner.readyComponents()).toEqual([]);
  const docs = await session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId });
  expect(docs[0]?.context.health).toBe('available');
  const selection = docs[0]!.sessionExecution!.selection;
  const bound = await session.compose(
    {
      tenantId: actor.tenantId,
      workspaceId: principal.workspaceId,
      subject: { kind: 'user', id: actor.subjectId },
      source: 'http-session',
      delegatedBy: null
    },
    selection
  );
  expect(bound).toHaveLength(1);
  expect(bound[0]!.executorEpoch).toBeUndefined();
  expect(target.describeCapability(bound[0]!.capability)).toBeNull();
  expect(
    (await session.catalog({ tenantId: actor.tenantId, userId: 'someone-else' })).every(
      (document) => !document.sessionExecution
    )
  ).toBe(true);
  await api.service.disable(actor, active.row.id, active.row.controlVersion);
  expect(
    await installedStore.transact(actor.tenantId, (state) =>
      state.bindings.map((binding) => binding.state)
    )
  ).toEqual(['released']);
  expect(h.owner.readyComponents()).toEqual([]);
  expect(await peer.connections()).toBe(0);
  expect(
    (await session.catalog({ tenantId: actor.tenantId, userId: actor.subjectId }))[0]
      ?.sessionExecution
  ).toBeUndefined();
});

it('invalidates cached schema pins when an MCP server serves an updated tool catalog', async () => {
  const cache = new SessionPluginContextCache();
  const h = harness({ onCatalogChange: () => cache.invalidate() });
  cleanup.push(() => h.owner.close());
  const peer = await loopbackPeer();
  cleanup.push(() => peer.close());
  const active = await activate(h, peer);
  const target = createPluginTarget([], undefined, [createMcpPluginExecutorResolver(h.owner)]);
  const session = new StandardMcpSession(
    h.service,
    h.owner,
    h.installedStore,
    target,
    principal.workspaceId
  );
  const user: ExecutionPrincipal = {
    tenantId: actor.tenantId,
    workspaceId: principal.workspaceId,
    subject: { kind: 'user', id: actor.subjectId },
    source: 'http-session',
    delegatedBy: null
  };
  const selection = {
    installationId: active.row.id,
    controlVersion: active.row.controlVersion,
    operations: [`${COMPONENT_ID}#echo`]
  };
  const load = vi.fn(() => session.compose(user, selection, true));
  const first = await cache.read('unchanged-installation-version', load);
  peer.catalog = [
    {
      name: 'echo',
      description: 'Updated schema',
      inputSchema: {
        type: 'object',
        properties: { value: { type: 'string' }, format: { type: 'string' } }
      }
    }
  ];
  await h.owner.listTools(
    { ...invocationFor(active.row, active.revision), tool: first[0]! },
    COMPONENT_ID
  );
  const updated = await cache.read('unchanged-installation-version', load);
  expect(load).toHaveBeenCalledTimes(2);
  expect(updated[0]!.plugin!.provider).not.toEqual(first[0]!.plugin!.provider);
  expect((await h.service.inspect(actor, active.row.id)).installation.controlVersion).toBe(
    active.row.controlVersion
  );
});
