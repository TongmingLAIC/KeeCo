import { boundedTestDatabase } from './helpers/bounded-test-database.js';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  InMemoryAgentPlatformStore,
  NativeAgentBuildService,
  WorkflowAuthoringService,
  WorkflowLifecycleService,
  canonicalizeSpec,
  canonicalizeWorkflowSpec,
  parseAgentSpec,
  parseWorkflowSpec,
  isGraphAgentSpec,
  GRAPH_AGENT_COMPILER_VERSION,
  GRAPH_WORKFLOW_COMPILER_VERSION,
  emptyEditorDocument,
  verifyNativeCandidate,
  type AgentPlatformStore,
  SqlAgentPlatformStore
} from '@keeco/agent-platform';
import { buildApp } from '../apps/api/src/app.js';

// Execute the original factory with its own aliases; never load client code into a core package.
const original = JSON.parse(
  execFileSync(
    process.execPath,
    [
      'node_modules/tsx/dist/cli.mjs',
      '--tsconfig',
      'src/client/tsconfig.json',
      'tests/fixtures/agent-definition/from-client.mjs'
    ],
    { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }
  )
) as Record<string, unknown>;
const historical = JSON.parse(
  readFileSync('tests/fixtures/agent-definition/legacy-specs.json', 'utf8')
) as Record<string, { spec: unknown; canonical: unknown }>;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const actor = { tenantId: 'personal', userId: 'person' };

describe('original frontend definition contract', () => {
  for (const key of ['agent', 'sandboxAgent', 'runnableAgent'])
    it(`preserves all fields of ${key}`, () => {
      const parsed = parseAgentSpec(original[key]);
      expect(parsed).toEqual(original[key]);
      const canonical = canonicalizeSpec(parsed);
      expect(JSON.parse(canonical.json)).toEqual(original[key]);
      expect(canonical.compilerVersion).toBe(GRAPH_AGENT_COMPILER_VERSION);
    });
  for (const key of ['workflow', 'sandboxWorkflow', 'runnableWorkflow'])
    it(`preserves all fields of ${key}`, () => {
      const parsed = parseWorkflowSpec(original[key]);
      expect(parsed).toEqual(original[key]);
      const canonical = canonicalizeWorkflowSpec(parsed);
      expect(JSON.parse(canonical.json)).toEqual(original[key]);
      expect(canonical.compilerVersion).toBe(GRAPH_WORKFLOW_COMPILER_VERSION);
    });
  it('preserves and fingerprints A2A opt-in while refusing malformed policy', () => {
    const base = parseAgentSpec(original.runnableAgent);
    const enabled = parseAgentSpec({ ...base, protocolPolicy: { a2a: true } });
    expect(enabled.protocolPolicy).toEqual({ a2a: true });
    expect(canonicalizeSpec(enabled).digest).not.toBe(canonicalizeSpec(base).digest);
    for (const protocolPolicy of [{ a2a: 'true' }, { a2a: true, public: true }, {}]) {
      expect(() => parseAgentSpec({ ...base, protocolPolicy })).toThrow();
    }
  });
  it('keeps historical canonical bytes and digests unchanged', () => {
    expect(canonicalizeSpec(parseAgentSpec(historical.agent!.spec))).toEqual(
      historical.agent!.canonical
    );
    expect(canonicalizeWorkflowSpec(parseWorkflowSpec(historical.workflow!.spec))).toEqual(
      historical.workflow!.canonical
    );
  });
  it('ignores object key order, preserves array order, and hashes full execution semantics', () => {
    const spec = parseAgentSpec(original.runnableAgent);
    const first = canonicalizeSpec(spec);
    expect(
      canonicalizeSpec(parseAgentSpec(Object.fromEntries(Object.entries(spec).reverse())))
    ).toEqual(first);
    const reordered = structuredClone(spec);
    reordered.graph.nodes.reverse();
    expect(canonicalizeSpec(reordered).digest).not.toBe(first.digest);
    const changed = structuredClone(spec);
    if (!isGraphAgentSpec(changed)) throw new Error('Original factory must produce a graph');
    changed.executionRequirements.sandbox = !changed.executionRequirements.sandbox;
    expect(canonicalizeSpec(changed).digest).not.toBe(first.digest);
    const instructions = structuredClone(spec);
    instructions.instructions.system += ' Retain every output.';
    expect(canonicalizeSpec(instructions).digest).not.toBe(first.digest);
  });
  it('rejects unknown nested fields and malformed full definitions instead of falling back to legacy', () => {
    const agent = parseAgentSpec(original.agent);
    for (const malformed of [
      { ...agent, graph: { ...agent.graph, schemaVersion: 'unknown/v1' } },
      {
        ...agent,
        executionRequirements: { ...agent.executionRequirements, networkPolicy: 'open' }
      },
      {
        ...agent,
        graph: {
          ...agent.graph,
          nodes: [{ ...agent.graph.nodes[0], undeclared: true }, ...agent.graph.nodes.slice(1)]
        }
      },
      {
        ...agent,
        graph: { ...agent.graph, controlEdges: [{ id: 'bad', from: 'start', to: 'end' }] }
      }
    ])
      expect(() => parseAgentSpec(malformed)).toThrow();
    const workflow = parseWorkflowSpec(original.workflow);
    expect(() =>
      parseWorkflowSpec({
        ...workflow,
        executionRequirements: { ...workflow.executionRequirements, undeclared: true }
      })
    ).toThrow();
  });
  it('allows editable dangling drafts but refuses canonical revision pins', () => {
    const spec = parseAgentSpec(original.agent);
    if (!isGraphAgentSpec(spec)) throw new Error('Original factory must produce a graph');
    for (const graph of [
      { ...spec.graph, entryNodeId: 'missing' },
      { ...spec.graph, nodes: [...spec.graph.nodes, spec.graph.nodes[0]!] },
      {
        ...spec.graph,
        controlEdges: [
          {
            from: { nodeId: 'missing', port: 'next' },
            to: { nodeId: spec.graph.entryNodeId, port: 'in' }
          }
        ]
      }
    ]) {
      const draft = parseAgentSpec({ ...spec, graph });
      expect(() => canonicalizeSpec(draft)).toThrow();
    }
  });
});

async function database() {
  const loaded = await loadConfig('.local/test-database.yaml');
  if (!loaded.database) throw new Error('Integration database required');
  const schema = `definition_${randomBytes(8).toString('hex')}`;
  const config = boundedTestDatabase(loaded.database, schema);
  const pool = createPool(config, () => {});
  cleanup.push(async () => {
    try {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return { pool, config };
}

function contract(make: () => Promise<AgentPlatformStore>) {
  it('preserves old revisions and candidates while new drafts, revisions and candidates retain full definitions', async () => {
    const store = await make();
    const author = new AgentAuthoringService(store);
    const workflows = new WorkflowAuthoringService(store);
    const input = { tenantId: actor.tenantId, actor: actor.userId, name: 'Definition' };
    const { agent } = await author.createAgent({ ...input, spec: historical.agent!.spec });
    const oldRevision = await author.pinRevision({ ...input, agentId: agent.id });
    const lifecycle = new AgentLifecycleService(store);
    const oldCandidate = await lifecycle.createCandidate({
      ...input,
      agentId: agent.id,
      requiredSuites: ['old-suite']
    });
    await author.updateDraft({
      ...input,
      agentId: agent.id,
      expectedVersion: 1,
      spec: original.runnableAgent
    });
    expect(
      (await new AgentAuthoringService(store).getDraft(actor.tenantId, agent.id)).spec
    ).toEqual(original.runnableAgent);
    await expect(
      author.updateDraft({ ...input, agentId: agent.id, expectedVersion: 1, spec: original.agent })
    ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    expect(await store.getRevision(actor.tenantId, oldRevision.id)).toEqual(oldRevision);
    expect(await store.getCandidate(actor.tenantId, oldCandidate.candidate.id)).toEqual(
      oldCandidate.candidate
    );
    expect((await author.pinRevision({ ...input, agentId: agent.id })).canonicalSpec).toEqual(
      original.runnableAgent
    );
    const { workflow } = await workflows.createWorkflow({
      ...input,
      spec: historical.workflow!.spec
    });
    const oldWorkflow = await workflows.pinRevision({ ...input, workflowId: workflow.id });
    const workflowLifecycle = new WorkflowLifecycleService(store);
    const oldWorkflowCandidate = await workflowLifecycle.createCandidate({
      ...input,
      workflowId: workflow.id
    });
    await workflows.saveDraft({
      ...input,
      workflowId: workflow.id,
      expectedVersion: 1,
      spec: original.runnableWorkflow
    });
    expect(
      (await new WorkflowAuthoringService(store).getDraft(actor.tenantId, workflow.id)).spec
    ).toEqual(original.runnableWorkflow);
    await expect(
      workflows.saveDraft({
        ...input,
        workflowId: workflow.id,
        expectedVersion: 1,
        spec: original.workflow
      })
    ).rejects.toMatchObject({ code: 'agent_version_conflict' });
    expect(await store.getWorkflowRevision(actor.tenantId, oldWorkflow.id)).toEqual(oldWorkflow);
    expect(
      await store.getWorkflowCandidate(actor.tenantId, oldWorkflowCandidate.candidate.id)
    ).toEqual(oldWorkflowCandidate.candidate);
    const next = await workflowLifecycle.createCandidate({ ...input, workflowId: workflow.id });
    expect(next.candidate.compilerVersion).toBe(GRAPH_WORKFLOW_COMPILER_VERSION);
    expect(next.snapshot.canonicalSpec).toEqual(original.runnableWorkflow);
    // Graph candidates follow the same admission contract as every other
    // spec: complete passing evidence approves and mints a
    // revision — executability itself is enforced per node by the workflow
    // port's fail-closed guards (workflow_node_kind_unsupported), never by
    // attestations. Incomplete evidence still denies below.
    for (const suite of next.candidate.requiredSuites)
      await workflowLifecycle.recordValidation({
        ...input,
        workflowId: workflow.id,
        candidateId: next.candidate.id,
        suite,
        result: 'passed'
      });
    const admission = await workflowLifecycle.admitCandidate({
      ...input,
      workflowId: workflow.id,
      candidateId: next.candidate.id
    });
    expect(admission.decision.outcome).toBe('approved');
    expect(admission.revision?.canonicalSpec).toEqual(original.runnableWorkflow);
    // The attestation discipline survives for graphs: a fresh workflow's
    // candidate whose required suites are NOT all passed is still denied —
    // reports cannot manufacture conformance, they can only witness it.
    // (createCandidate is idempotent by digest, so the denial needs a new
    // workflow, not another candidate of this one.)
    const bareWorkflow = await workflows.createWorkflow({
      ...input,
      spec: original.runnableWorkflow
    });
    const bare = await workflowLifecycle.createCandidate({
      ...input,
      workflowId: bareWorkflow.workflow.id
    });
    const bareAdmission = await workflowLifecycle.admitCandidate({
      ...input,
      workflowId: bareWorkflow.workflow.id,
      candidateId: bare.candidate.id
    });
    expect(bareAdmission.decision.outcome).toBe('denied');
    expect(bareAdmission.revision).toBeNull();
    expect(
      (await workflows.pinRevision({ ...input, workflowId: workflow.id })).canonicalSpec
    ).toEqual(original.runnableWorkflow);
    await expect(author.getDraft('elsewhere', agent.id)).rejects.toMatchObject({
      code: 'agent_not_found'
    });
    await expect(workflows.getDraft('elsewhere', workflow.id)).rejects.toMatchObject({
      code: 'workflow_not_found'
    });
  });
  it('retains full graph in a real native build but denies unsupported execution semantics', async () => {
    const store = await make();
    const { agent } = await new AgentAuthoringService(store).createAgent({
      tenantId: actor.tenantId,
      actor: actor.userId,
      name: 'Graph',
      spec: original.runnableAgent
    });
    const builder = new NativeAgentBuildService(store, async () => true);
    const built = await builder.build(actor, { agentId: agent.id, expectedDraftVersion: 1 });
    verifyNativeCandidate(built.candidate, built.artifact, false);
    expect(built.candidate.compilerVersion).toBe(GRAPH_AGENT_COMPILER_VERSION);
    expect(built.candidate.canonicalSpec.graph).toEqual(
      parseAgentSpec(original.runnableAgent).graph
    );
    expect(built.candidate.canonicalSpec.executionRequirements).toEqual(
      parseAgentSpec(original.runnableAgent).executionRequirements
    );
    expect(() => verifyNativeCandidate(built.candidate, built.artifact, true)).toThrow();
    const admission = new AgentAdmissionService(
      store,
      new CandidateConfigurationService(store),
      async () => true
    );
    const result = await admission.requestAdmission(actor, {
      agentId: agent.id,
      candidateId: built.candidate.id
    });
    expect(result.decision.outcome).toBe('denied');
    expect(result.revision).toBeNull();
  });
}
describe('definition persistence (memory)', () =>
  contract(async () => new InMemoryAgentPlatformStore()));
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('definition persistence (PostgreSQL)', () => {
  contract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine((await database()).pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );
  it('lets a registered person without admin roles save original drafts/layouts and read them after app restart', async () => {
    const { pool, config: databaseConfig } = await database();
    const config = configSchema.parse({ database: databaseConfig, logging: { level: 'silent' } });
    let app = (await buildApp(config)).app;
    cleanup.push(() => app.close());
    const register = async (name: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { email: `${name}@example.test`, password: 'definition-password-123' }
      });
      expect(response.statusCode, response.body).toBe(201);
      const raw = response.headers['set-cookie'];
      const cookie = (Array.isArray(raw) ? raw[0]! : raw!).split(';')[0]!;
      const contexts = (
        await app.inject({ url: '/api/v1/account/contexts', headers: { cookie } })
      ).json();
      return { cookie, contextId: contexts.contexts[0].id as string };
    };
    const person = await register('person');
    const other = await register('other');
    await pool.query('DELETE FROM identity_user_roles WHERE user_id=$1', [person.contextId]);
    await pool.query("UPDATE identity_users SET roles='[]'::jsonb WHERE id=$1", [person.contextId]);
    const headers = { cookie: person.cookie };
    const document = { ...emptyEditorDocument(), viewport: { x: 73, y: -29, zoom: 1.25 } };
    const saved: { draft: string; editor: string; spec: unknown }[] = [];
    for (const kind of ['agent', 'workflow'] as const) {
      const base = `/api/v1/${kind}s`;
      const created = await app.inject({
        method: 'POST',
        url: base,
        headers,
        payload: { name: 'Original definition', spec: original[kind] }
      });
      expect(created.statusCode, created.body).toBe(201);
      const query = `?${kind}Id=${created.json().id}`;
      const draft = `${base}/draft${query}`;
      expect((await app.inject({ url: draft, headers })).json().spec).toEqual(original[kind]);
      const next = original[kind === 'agent' ? 'runnableAgent' : 'runnableWorkflow'];
      const update = `${base}/draft/${kind === 'agent' ? 'update' : 'save'}${query}`;
      const body = { expectedVersion: 1, spec: next };
      const updated = await app.inject({ method: 'POST', url: update, headers, payload: body });
      expect(updated.statusCode, updated.body).toBe(200);
      expect(updated.json().spec).toEqual(next);
      expect(
        (await app.inject({ method: 'POST', url: update, headers, payload: body })).statusCode
      ).toBe(409);
      const invalid = await app.inject({
        method: 'POST',
        url: update,
        headers,
        payload: {
          expectedVersion: 2,
          spec: { ...parseAgentSpec(original.agent), graph: { unrecognized: true } }
        }
      });
      expect(invalid.statusCode, invalid.body).toBe(422);
      const editorBase = `${base}/${kind === 'agent' ? 'draft/' : ''}editor-document`;
      const layout = await app.inject({
        method: 'POST',
        url: `${editorBase}/${kind === 'agent' ? 'update' : 'save'}${query}`,
        headers,
        payload: { expectedVersion: 1, document }
      });
      expect(layout.statusCode, layout.body).toBe(200);
      const foreignDraft = await app.inject({ url: draft, headers: { cookie: other.cookie } });
      expect(foreignDraft.statusCode, foreignDraft.body).toBe(403);
      expect(foreignDraft.json().error.code).toBe('resource_denied');
      expect(foreignDraft.json()).not.toHaveProperty('spec');
      saved.push({ draft, editor: `${editorBase}${query}`, spec: next });
    }
    await app.close();
    app = (await buildApp(config)).app;
    for (const row of saved) {
      const draft = await app.inject({ url: row.draft, headers });
      expect(draft.statusCode, draft.body).toBe(200);
      expect(draft.json()).toMatchObject({ version: 2, spec: row.spec });
      expect((await app.inject({ url: row.editor, headers })).json().document).toEqual(document);
    }
  });
});
