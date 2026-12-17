import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { importManifestPackage, parseAgentSkill } from '@keeco/imports';
import { readHostBundle } from '@keeco/plugins/composition';
import { SqliteDatabase } from '@keeco/storage';
import { kleinAnalysisPending } from '@keeco/plugins/klein/host/tools';
import {
  KleinWorkflowHost,
  checkWorkflowBundle,
  workflowTrust
} from '@keeco/plugins/klein/host/workflow';

it('opens project files to a Klein run only after its static analysis', () => {
  const klein = { cordis: { sourceNamespace: 'bundled', packageKey: 'klein' }, operations: [] };
  const selected = {
    tools: [
      { capability: 'klein.draft', sessionPlugin: klein },
      { capability: 'workspace.files.read' }
    ],
    pluginComposition: [{ selection: klein }]
  };
  expect(kleinAnalysisPending({ tools: [{ capability: 'workspace.files.read' }] }, [])).toBe(false);
  expect(kleinAnalysisPending(selected, [])).toBe(true);
  expect(kleinAnalysisPending(selected, [{ tool: 'klein.inspect', arguments: {} }])).toBe(true);
  expect(
    kleinAnalysisPending(selected, [{ tool: 'klein.inspect', arguments: { discover: true } }])
  ).toBe(false);
  expect(kleinAnalysisPending(selected, [{ tool: 'klein.draft', arguments: {} }])).toBe(false);
  // Installed but only available on demand: an unrelated task keeps its workspace files.
  expect(
    kleinAnalysisPending(
      { ...selected, pluginComposition: [{ selection: klein, onDemand: true }] },
      []
    )
  ).toBe(false);
});

const kleinModule = (path: string) =>
  new URL('../packages/plugins/src/modules/klein/' + path, import.meta.url).href;

it('retains the requested spelling in the plugin picker while normalizing package identity', async () => {
  const { sourceProject } = await import(kleinModule('compiler/source-project.mjs'));
  const project = await mkdtemp(join(tmpdir(), 'klein-display-name-'));
  try {
    expect(await sourceProject(project, { packageKey: 'KeeCo-HMR' })).toEqual({
      key: 'keeco-hmr',
      name: 'KeeCo-HMR',
      version: '0.1.0'
    });
    expect(await sourceProject(project, { packageKey: '@team/records' })).toMatchObject({
      key: '@team/records',
      name: 'Records'
    });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it('ships the unified workflow inventory and rejects a retired or incomplete candidate offline', async () => {
  const producer = await readHostBundle('klein');
  const trust = workflowTrust(producer);
  const asset = (path: string) =>
    JSON.parse(Buffer.from(producer.supply.files.find((f) => f.path === path)!.content).toString());
  expect(asset('compiler/upstream.lock.json').repository).toBe(
    'https://github.com/TongmingLAIC/Klein'
  );
  expect(asset('contracts/catalog.json').tools.map((t: { name: string }) => t.name)).toEqual([
    'klein.inspect',
    'klein.draft',
    'klein.observe',
    'klein.validate',
    'klein.compile',
    'klein.rehearse',
    'klein.install'
  ]);
  expect(() =>
    checkWorkflowBundle(
      [{ path: 'provenance.json', bytes: Buffer.from('{"schema":"keeco.plane-handoff/1"}') }],
      trust
    )
  ).toThrow('klein_workflow_assets_changed');
});

const upstream = process.env.KLEIN_WORKFLOW_ROOT;

it('keeps interrupted workflow receipts across host restart without replaying writes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klein-recovery-'));
  const file = join(root, 'host.sqlite');
  let db = await SqliteDatabase.open(file);
  const tenant = newEntityId(),
    subject = newEntityId(),
    session = newEntityId(),
    run = newEntityId(),
    call = newEntityId(),
    workflow = newEntityId();
  const snapshot = {
    status: 'waiting_user',
    graph: { nodes: [{ id: 'first' }, { id: 'second' }] },
    steps: [{ id: 'first', status: 'completed' }]
  };
  try {
    await new KleinWorkflowHost(db, root).initialize();
    await db.query(
      'INSERT INTO klein_mcp_workflows(scope,workflow_id,query_digest,status,snapshot,tenant_id,subject_id,session_id) VALUES (?,?,?,?,?,?,?,?)',
      [
        'scope',
        workflow,
        'query',
        'waiting_user',
        JSON.stringify(snapshot),
        tenant,
        subject,
        session
      ]
    );
    await db.query('INSERT INTO klein_workflow_calls VALUES (?,?,?)', [run, call, workflow]);
    await db.close();
    db = await SqliteDatabase.open(file);
    const restarted = new KleinWorkflowHost(db, root);
    await restarted.initialize();
    expect(await restarted.state(tenant, subject, session, run, call)).toMatchObject({
      result: { status: 'needs_review', previous: snapshot }
    });
    expect(await restarted.state(tenant, newEntityId(), session, run, call)).toBeNull();
    expect(await restarted.state(tenant, subject, newEntityId(), run, call)).toBeNull();
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('finds a saved project draft without asking the caller for a path', async () => {
  const { loadWorkflowInputs } = await import(kleinModule('compiler/workflow.mjs'));
  const source = await mkdtemp(join(tmpdir(), 'klein-drafts-'));
  const load = (args = {}) => loadWorkflowInputs({ source, args });
  const draft = async (directory: string, id: string) => {
    await mkdir(join(source, directory, 'evidence'), { recursive: true });
    await writeFile(join(source, directory, 'workflow.json'), JSON.stringify({ id }));
    await writeFile(join(source, directory, 'catalog.json'), '{}');
    await writeFile(join(source, directory, 'evidence/evidence.json'), '{}');
  };
  try {
    expect(await load()).toEqual({ status: 'workflow_not_found', candidates: [] });
    await draft('klein/issues', 'issues');
    await symlink(join(source, 'klein/issues'), join(source, 'klein/linked'), 'dir');
    expect(await load()).toMatchObject({ workflow: { id: 'issues' } });
    await writeFile(
      join(source, 'klein/issues/evidence/proposal.json'),
      JSON.stringify({ stale: true })
    );
    expect((await load()).proposal).toBeUndefined();
    expect((await load({ reuseProposal: true })).proposal).toEqual({ stale: true });
    await draft('klein/pull-requests', 'pull-requests');
    expect(await load()).toEqual({
      status: 'workflow_selection_required',
      candidates: ['klein/issues', 'klein/pull-requests']
    });
    expect(await load({ workflowDirectory: 'klein/issues' })).toMatchObject({
      workflow: { id: 'issues' }
    });
    await draft('.', 'root');
    expect(await load()).toMatchObject({ workflow: { id: 'root' } });
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

it.skipIf(!upstream)(
  'drafts unresolved business steps without inventing an endpoint or reading source',
  async () => {
    const { createWorkflowDraft, draftTargets } = await import(kleinModule('compiler/draft.mjs'));
    const task = {
      id: 'issue.create',
      description: 'Create an issue and verify the result',
      steps: [
        {
          id: 'issue',
          type: 'form',
          fields: { title: { schema: { type: 'string' }, intent: 'required' } }
        }
      ]
    };
    expect(draftTargets(task)).toEqual([]);
    const draft = await createWorkflowDraft({
      root: upstream,
      extracted: {
        interfaces: [],
        tools: [],
        sourceEvidence: { items: [] },
        nextOffset: null,
        nextInterfaceOffset: null
      },
      task
    });
    expect(draft.status).toBe('incomplete_draft');
    expect(draft.catalog.tools).toEqual([]);
    expect(draft.workflow.nodes).toMatchObject([
      { id: 'issue', type: 'form', tool: 'unresolved_issue_action' }
    ]);
    expect(draft.missing).toContainEqual({
      node: 'issue',
      role: 'action',
      kind: 'request',
      reason: 'operation_required',
      locations: []
    });
    expect(draft.validation.status).toBe('invalid');
  }
);

it.skipIf(!upstream)(
  'ships the pinned upstream skill body after the KeeCo tool mapping',
  async () => {
    const producer = await readHostBundle('klein');
    const path = 'skills/web-app-workflow/SKILL.md';
    const asset = (name: string) =>
      producer.supply.files.find((file) => file.path === name)!.content;
    const { repository, commit } = JSON.parse(
      new TextDecoder().decode(asset('compiler/upstream.lock.json'))
    );
    const original = parseAgentSkill(await readFile(join(upstream!, path)), 'web-app-workflow');
    const shipped = parseAgentSkill(asset(path), 'web-app-workflow');
    const base = repository + '/blob/' + commit + '/';
    expect(shipped.metadata['metadata']).toEqual({ upstream: base + path });
    expect(shipped.body.split('## 上游流程\n')[1]?.trim()).toBe(
      original.body.replaceAll('](../../', '](' + base).trim()
    );
  }
);

it.skipIf(!upstream)(
  'binds a request for more evidence to the current model adaptation',
  async () => {
    const { compileWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const root = await mkdtemp(join(tmpdir(), 'klein-adaptation-'));
    try {
      const source = join(upstream!, 'examples/gitea');
      const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
      const saved = await load('evidence/proposal.json');
      const args = {
        workflow: await load('workflow.json'),
        catalog: await load('catalog.json'),
        evidence: { ...(await load('evidence/evidence.json')), source_refs: saved.evidence_refs },
        identityTool: saved.bindings.identity.tool
      };
      const details = { reason: 'Readback response shape is missing.' };
      const request = (id: string, revision: number, native = false) =>
        compileWorkflow({
          source,
          root: upstream,
          output: join(root, 'plugin'),
          args,
          attempt: { id, directory: join(root, id) },
          assertCurrent: async () => {},
          host: {
            async call(tool: string, { messages }: { messages: { content: string }[] }) {
              expect(tool).toBe('model.chat');
              const context = JSON.parse(messages[1]!.content);
              expect(context).toMatchObject({ run_id: id, plan: args.workflow });
              const envelope = {
                run_id: context.run_id,
                context_revision: revision,
                resume_revision: 0,
                tool: 'needs_evidence'
              };
              if (native)
                return {
                  content: 'I need a readback response to continue.',
                  tool_calls: [
                    {
                      function: {
                        name: 'needs_evidence',
                        arguments: JSON.stringify({
                          run_id: id,
                          resume_revision: 0,
                          context_revision: revision,
                          ...details
                        })
                      }
                    }
                  ]
                };
              return {
                content: JSON.stringify({
                  ...envelope,
                  arguments_json: JSON.stringify(details)
                })
              };
            }
          }
        });
      const id = newEntityId();
      expect(await request(id, 0)).toEqual({ status: 'needs_evidence', details, adaptationId: id });
      const nativeId = newEntityId();
      expect(await request(nativeId, 0, true)).toEqual({
        status: 'needs_evidence',
        details,
        adaptationId: nativeId
      });
      await expect(request(newEntityId(), 1)).rejects.toThrow('different revision');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(!upstream)(
  'stops on missing evidence before calling the model or publishing a package',
  async () => {
    const { compileWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const source = join(upstream!, 'examples/gitea');
    const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
    const saved = await load('evidence/proposal.json');
    const evidence = await load('evidence/evidence.json');
    const result = await compileWorkflow({
      source,
      root: upstream,
      args: {
        workflow: await load('workflow.json'),
        catalog: await load('catalog.json'),
        evidence: {
          ...evidence,
          source_refs: saved.evidence_refs,
          items: evidence.items.filter((item: { kind: string }) => item.kind === 'source')
        },
        identityTool: saved.bindings.identity.tool
      },
      assertCurrent: async () => {},
      host: {
        async call() {
          throw Error('No model or package call is allowed with incomplete evidence');
        }
      }
    });
    expect(result).toMatchObject({
      status: 'needs_evidence',
      stage: 'evidence',
      missing: expect.arrayContaining([
        expect.objectContaining({ node: 'identity', kind: 'network' }),
        expect.objectContaining({ node: 'first', kind: 'page' }),
        expect.objectContaining({ node: 'first', kind: 'network' })
      ])
    });
  }
);

it.skipIf(!upstream).each([
  ['docmost', false],
  ['gitea', false],
  ['gitea', true],
  ['plane', false]
])('builds the same %s graph as upstream (new binding: %s)', async (site, generate) => {
  const { compileWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
  const root = await mkdtemp(join(tmpdir(), 'klein-replay-'));
  try {
    const source = join(upstream!, 'examples', site);
    const expected = JSON.parse(await readFile(join(source, 'package/bundle.json'), 'utf8'));
    const proposal = JSON.parse(await readFile(join(source, 'evidence/proposal.json'), 'utf8'));
    const trust = workflowTrust(await readHostBundle('klein'));
    const id = newEntityId();
    const calls: string[] = [];
    const load = async (file: string) => JSON.parse(await readFile(join(source, file), 'utf8'));
    const result = await compileWorkflow({
      source,
      root: upstream,
      output: join(root, 'plugin'),
      profile: { key: site, name: site, version: '1.0.0' },
      args: generate
        ? {
            workflow: await load('workflow.json'),
            catalog: await load('catalog.json'),
            evidence: {
              ...(await load('evidence/evidence.json')),
              source_refs: proposal.evidence_refs
            },
            identityTool: proposal.bindings.identity.tool
          }
        : { reuseProposal: true },
      attempt: { id, directory: join(root, 'adaptation') },
      assertCurrent: async () => {},
      host: {
        async call(name: string, input: { files?: { path: string; contentBase64: string }[] }) {
          calls.push(name);
          if (name === 'model.chat') {
            expect(generate).toBe(true);
            return {
              tool_calls: [
                {
                  function: {
                    name: 'propose_bindings',
                    arguments: JSON.stringify({
                      ...proposal,
                      run_id: id,
                      resume_revision: 0,
                      context_revision: 0
                    })
                  }
                }
              ]
            };
          }
          expect(name).toBe('plugins.validate');
          const assets = input.files!.map((f) => ({
            path: f.path,
            bytes: Buffer.from(f.contentBase64, 'base64')
          }));
          expect(checkWorkflowBundle(assets, trust).graph).toEqual(expected);
          const { rootKind, supply } = importManifestPackage(
            assets.map(({ path, bytes }) => ({ path, content: bytes }))
          );
          expect(rootKind).toBe('Plugin');
          expect(supply).toMatchObject({ format: 'bundle', packageKey: site });
          expect(supply.components.map(({ id }) => id)).toContain('skill:use-compiled-plugin');
          expect(() =>
            checkWorkflowBundle(
              assets.map((f) =>
                f.path === 'runtime/engine.mjs' ? { ...f, bytes: Buffer.from('changed') } : f
              ),
              trust
            )
          ).toThrow('klein_workflow_code_changed');
          return { packageKey: site };
        }
      }
    });
    expect(calls).toEqual(generate ? ['model.chat', 'plugins.validate'] : ['plugins.validate']);
    expect(result.bundleRevision).toBe(expected.revision);
    // Saved as evidence/proposal.json, this is what rebuilds the package without a model.
    expect(result.proposal).toEqual({
      bindings: expected.content.bindings,
      evidence_refs: proposal.evidence_refs
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(!upstream).each(['docmost', 'gitea', 'plane'])(
  'validates the saved %s proposal without building',
  async (site) => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const result = await validateWorkflow({
      source: join(upstream!, 'examples', site),
      root: upstream,
      args: { reuseProposal: true }
    });
    expect(result).toMatchObject({ status: 'valid', errors: [], missing: [] });
    expect(result.nodes.length).toBeGreaterThan(0);
  }
);

it('locates the frontend of a project', async () => {
  const { frontendRoots } = await import(kleinModule('compiler/source-project.mjs'));
  const project = await mkdtemp(join(tmpdir(), 'klein-frontend-'));
  try {
    const write = async (path: string, text: string) => {
      await mkdir(join(project, path, '..'), { recursive: true });
      await writeFile(join(project, path), text);
    };
    expect(await frontendRoots(project)).toEqual(['.']);
    await write('server/package.json', JSON.stringify({ dependencies: { express: '5' } }));
    await write('apps/web/package.json', JSON.stringify({ dependencies: { react: '19' } }));
    await write('apps/web/node_modules/vue/package.json', JSON.stringify({ name: 'vue' }));
    await write('legacy/src/main/webapp/index.jsp', '<html></html>');
    expect((await frontendRoots(project)).sort()).toEqual(['apps/web', 'legacy/src/main/webapp']);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

it.skipIf(!upstream)(
  'rejects source evidence that does not quote a file of the project',
  async () => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const source = join(upstream!, 'examples/gitea');
    const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
    const evidence = await load('evidence/evidence.json');
    const quoted = evidence.items.find((item: { kind: string }) => item.kind === 'source');
    const text = quoted.text + '\n// written from memory';
    const args = {
      workflow: await load('workflow.json'),
      catalog: await load('catalog.json'),
      proposal: await load('evidence/proposal.json'),
      evidence: {
        ...evidence,
        items: evidence.items.map((item: object) =>
          item === quoted
            ? { ...quoted, text, sha256: createHash('sha256').update(text).digest('hex') }
            : item
        )
      }
    };
    expect(await validateWorkflow({ source, root: upstream, args })).toMatchObject({
      status: 'invalid',
      errors: [{ stage: 'evidence', code: 'SOURCE_NOT_IN_PROJECT' }]
    });
  }
);

it.skipIf(!upstream)(
  'reports each stage on its own and lists every missing evidence item',
  async () => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const source = join(upstream!, 'examples/gitea');
    const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
    const workflow = await load('workflow.json');
    const catalog = await load('catalog.json');
    const evidence = await load('evidence/evidence.json');
    const proposal = await load('evidence/proposal.json');
    const validate = (args: object) => validateWorkflow({ source, root: upstream, args });

    const unverified = structuredClone(workflow);
    for (const node of unverified.nodes) if (node.type === 'form') delete node.verify;
    // The saved evidence was hashed for the original graph, so both problems are reported.
    const broken = await validate({ workflow: unverified, catalog, evidence });
    expect(broken).toMatchObject({ status: 'invalid' });
    expect(broken.errors).toContainEqual({ stage: 'graph', code: 'VERIFICATION_REQUIRED' });
    expect(broken.errors).toContainEqual(
      expect.objectContaining({ stage: 'evidence', code: 'EVIDENCE_PLAN_CHANGED' })
    );
    expect(await validate({ workflow, catalog, evidence })).toMatchObject({
      status: 'awaiting_proposal'
    });

    const keys = ['identity', ...workflow.nodes.map((node: { id: string }) => node.id)];
    const unbound = await validate({
      workflow,
      catalog,
      evidence,
      proposal: { ...proposal, evidence_refs: {} }
    });
    expect(unbound).toMatchObject({
      status: 'invalid',
      errors: [{ stage: 'evidence', code: 'EVIDENCE_REFS_REQUIRED', detail: 'identity' }]
    });
    expect(unbound.missing).toEqual(keys.map((key) => ({ node: key, kind: 'references' })));

    // One source item satisfies every node's source lookup and nothing else.
    const sourceItem = evidence.items.find((item: { kind: string }) => item.kind === 'source');
    const partial = await validate({
      workflow,
      catalog,
      evidence,
      proposal: {
        ...proposal,
        evidence_refs: Object.fromEntries(keys.map((key) => [key, [sourceItem.id]]))
      }
    });
    const identity = catalog.tools.find(
      (tool: { name: string }) => tool.name === proposal.bindings.identity.tool
    );
    expect(partial.errors).toEqual([
      { stage: 'evidence', code: 'NETWORK_EVIDENCE_MISSING', detail: identity.name }
    ]);
    expect(partial.missing).toContainEqual({
      node: 'identity',
      kind: 'network',
      tool: identity.name,
      method: identity.request.method,
      path: identity.request.path
    });
    expect(partial.missing.some((gap: { kind: string }) => gap.kind === 'page')).toBe(true);
    expect(
      partial.missing.some(
        (gap: { kind: string; node: string }) => gap.kind === 'network' && gap.node !== 'identity'
      )
    ).toBe(true);
    expect(partial.missing.some((gap: { kind: string }) => gap.kind === 'source')).toBe(false);
  }
);

it.skipIf(!upstream)(
  'binds directory evidence without a plan hash to the loaded graph',
  async () => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const source = join(upstream!, 'examples/gitea');
    const root = await mkdtemp(join(tmpdir(), 'klein-validate-'));
    try {
      const directory = join(root, 'workflow');
      await mkdir(join(directory, 'evidence'), { recursive: true });
      for (const name of ['workflow.json', 'catalog.json', 'evidence/proposal.json'])
        await copyFile(join(source, name), join(directory, name));
      // The evidence quotes these files.
      await cp(join(source, 'source'), join(root, 'source'), { recursive: true });
      const { plan_sha256, ...evidence } = JSON.parse(
        await readFile(join(source, 'evidence/evidence.json'), 'utf8')
      );
      const file = join(directory, 'evidence/evidence.json');
      const validate = () =>
        validateWorkflow({
          source: root,
          root: upstream,
          args: { workflowDirectory: 'workflow', reuseProposal: true }
        });

      await writeFile(file, JSON.stringify(evidence));
      expect(await validate()).toMatchObject({ status: 'valid', planSha256: plan_sha256 });
      await writeFile(file, JSON.stringify({ ...evidence, plan_sha256: '0'.repeat(64) }));
      expect(await validate()).toMatchObject({
        status: 'invalid',
        errors: [
          {
            stage: 'evidence',
            code: 'EVIDENCE_PLAN_CHANGED',
            detail: 'remove evidence.plan_sha256 or set it to ' + plan_sha256
          }
        ]
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(!upstream)(
  'reports unresolved request sites and data flows from the extraction',
  async () => {
    const { analyzeProject } = await import(kleinModule('compiler/compile-plugin.mjs'));
    const { compilerPython } = await import(kleinModule('engine/toolchain.mjs'));
    const python = await compilerPython({ path: process.env.PATH }, undefined);
    const extract = (source: string, options: object = {}) =>
      analyzeProject({
        source,
        compiler: join(upstream!, 'compiler'),
        python,
        path: process.env.PATH,
        options: { sourceRoots: ['.'], ...options }
      }) as Promise<{
        tools: { name: string; request: { path: string } }[];
        totalTools: number;
        nextOffset: number | null;
        interfaces: { status: string; method: string; path: string | null; blockers: string[] }[];
        totalInterfaces: number;
        dependencies: unknown[];
        blockers: { reason: string; interfaces: number }[];
      }>;
    const example = (site: string) => join(upstream!, 'examples', site, 'source');

    // Nothing became a tool here; the author still learns where each request site is and why.
    const plane = await extract(example('plane'));
    expect(plane).toMatchObject({ tools: [], totalTools: 0, totalInterfaces: 2 });
    expect(plane.interfaces).toHaveLength(2);
    expect(plane.nextOffset).toBeNull();
    expect(
      plane.interfaces.every((item) => item.status === 'partial' && item.blockers.length > 0)
    ).toBe(true);
    expect(plane.blockers).toContainEqual({
      reason: 'Unresolved request-like site; may not be an HTTP request',
      interfaces: 1
    });

    const docmost = await extract(example('docmost'));
    expect(docmost.totalTools).toBe(172);
    const spaces = await extract(example('docmost'), {
      query: { method: 'POST', pathContains: '/spaces' }
    });
    expect(spaces.totalTools).toBeGreaterThan(0);
    expect(spaces.totalTools).toBeLessThan(docmost.totalTools);
    expect(spaces.tools.every((tool) => tool.request.path.includes('/spaces'))).toBe(true);
    expect(spaces.dependencies.length).toBeGreaterThan(0);
    expect(
      (await extract(example('docmost'), { query: { pathContains: '/spaces', limit: 5 } })).tools
    ).toHaveLength(5);
  },
  120_000
);

it.skipIf(!upstream)(
  'returns usable source roots when a frontend exceeds the analysis budget',
  async () => {
    const { analyzeProject } = await import(kleinModule('compiler/compile-plugin.mjs'));
    const { compilerPython } = await import(kleinModule('engine/toolchain.mjs'));
    const python = await compilerPython({ path: process.env.PATH }, undefined);
    const project = await mkdtemp(join(tmpdir(), 'klein-source-budget-'));
    const extract = (sourceRoots: string[]) =>
      analyzeProject({
        source: project,
        compiler: join(upstream!, 'compiler'),
        python,
        options: { sourceRoots }
      });
    try {
      for (const name of ['records', 'samples', '.private', 'node_modules']) {
        await mkdir(join(project, 'frontend', name), { recursive: true });
      }
      await symlink('records', join(project, 'frontend/alias'), 'dir');
      await writeFile(
        join(project, 'frontend/records/api.ts'),
        "export const me = () => fetch('/me');"
      );
      const sample = ' '.repeat(2_000_000);
      for (let i = 0; i < 15; i++) {
        await writeFile(join(project, 'frontend/samples', `sample${i}.js`), sample);
      }
      const error = await extract(['frontend']).catch((cause: Error) => cause);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('Source budget exceeded');
      expect(error.message).toContain('frontend/records');
      expect(error.message).not.toMatch(/frontend\/(?:\.private|node_modules|alias)/);
      await expect(extract(['frontend/records', 'frontend/samples'])).rejects.toThrow(
        /Source budget exceeded[^\n]*frontend\/records/
      );
      expect(await extract(['frontend/records'])).toMatchObject({
        tools: [expect.objectContaining({ request: expect.objectContaining({ path: '/me' }) })]
      });
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  },
  120_000
);

it.skipIf(!upstream)(
  'passes a project route map to the interface compiler and refuses one outside the project',
  async () => {
    const { analyzeProject } = await import(kleinModule('compiler/compile-plugin.mjs'));
    const { compilerPython } = await import(kleinModule('engine/toolchain.mjs'));
    const python = await compilerPython({ path: process.env.PATH }, undefined);
    const project = await mkdtemp(join(tmpdir(), 'klein-routemap-'));
    const extract = (compiler: object) =>
      analyzeProject({
        source: project,
        compiler: join(upstream!, 'compiler'),
        python,
        path: process.env.PATH,
        options: { sourceRoots: ['.'], compiler }
      });
    try {
      await writeFile(
        join(project, 'api.ts'),
        "export const me = () => fetch('/me').then((r) => r.json());\n"
      );
      await writeFile(join(project, 'routes.json'), JSON.stringify({ routes: { home: '/' } }));
      expect(await extract({ routeMap: 'routes.json' })).toMatchObject({ totalTools: 1 });
      await expect(extract({ routeMap: '../routes.json' })).rejects.toThrow(
        'Expected a project-relative source path'
      );
      await expect(extract({ routeMap: 'missing.json' })).rejects.toThrow(
        'Invalid compiler route map: missing.json'
      );
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  },
  120_000
);

// The adapter reconciles every page with the runtime's own validator before the model sees it.
async function reconciledInspection(site: string, query: object = {}) {
  const { analyzeProject } = await import(kleinModule('compiler/compile-plugin.mjs'));
  const { reconcile } = await import(kleinModule('compiler/completion.mjs'));
  const { compilerPython } = await import(kleinModule('engine/toolchain.mjs'));
  const { pathToFileURL } = await import('node:url');
  const { validateRequest } = await import(
    pathToFileURL(join(upstream!, 'runtime/contract.mjs')).href
  );
  const python = await compilerPython({ path: process.env.PATH }, undefined);
  const page = await analyzeProject({
    source: join(upstream!, 'examples', site, 'source'),
    compiler: join(upstream!, 'compiler'),
    python,
    path: process.env.PATH,
    options: { sourceRoots: ['.'], query }
  });
  return reconcile(page, validateRequest);
}

it.skipIf(!upstream)('drafts an exact servlet variant from upstream JSP analysis', async () => {
  const { analyzeProject } = await import(kleinModule('compiler/compile-plugin.mjs'));
  const { reconcile } = await import(kleinModule('compiler/completion.mjs'));
  const { createWorkflowDraft, draftTargets } = await import(kleinModule('compiler/draft.mjs'));
  const { compilerPython } = await import(kleinModule('engine/toolchain.mjs'));
  const { pathToFileURL } = await import('node:url');
  const { validateRequest } = await import(
    pathToFileURL(join(upstream!, 'runtime/contract.mjs')).href
  );
  const python = await compilerPython({ path: process.env.PATH }, undefined);
  const source = await mkdtemp(join(tmpdir(), 'klein-jsp-'));
  try {
    await writeFile(
      join(source, 'records.jsp'),
      [
        '<%@ page contentType="text/html; charset=UTF-8" %>',
        '<script>',
        "async function openRecords() { return fetch('/RecordsServlet?method=Open'); }",
        "async function closedRecords() { return fetch('/RecordsServlet?method=Closed'); }",
        '</script>'
      ].join('\n')
    );
    await writeFile(join(source, 'vendor.min.js'), 'fetch("/library")');
    const operation = { method: 'GET', path: '/RecordsServlet' };
    const task = {
      id: 'records.list',
      description: 'List open records',
      steps: [{ id: 'records', type: 'read', operation }]
    };
    const extracted = reconcile(
      await analyzeProject({
        source,
        compiler: join(upstream!, 'compiler'),
        python,
        options: { sourceRoots: ['.'], targets: draftTargets(task) }
      }),
      validateRequest
    );
    expect(extracted.skipped).toEqual([{ path: 'vendor.min.js', reason: 'minified_library_file' }]);
    const ambiguous = await createWorkflowDraft({ root: upstream, task, extracted });
    expect(ambiguous).toMatchObject({
      status: 'incomplete_draft',
      missing: expect.arrayContaining([
        expect.objectContaining({
          node: 'records',
          kind: 'request',
          reason: 'request_ambiguous',
          alternatives: expect.arrayContaining([
            expect.objectContaining({
              request: { ...operation, query: { method: { literal: 'Open' } } }
            }),
            expect.objectContaining({
              request: { ...operation, query: { method: { literal: 'Closed' } } }
            })
          ])
        })
      ])
    });
    const toolName = extracted.tools.find(
      (tool: { request: { query?: { method?: { literal: string } } } }) =>
        tool.request.query?.method?.literal === 'Open'
    ).name;
    const selected = {
      ...task,
      steps: [{ ...task.steps[0], operation: { ...operation, toolName } }]
    };
    const draft = await createWorkflowDraft({ root: upstream, task: selected, extracted });
    expect(draft).toMatchObject({
      status: 'awaiting_evidence',
      catalog: {
        tools: [
          { name: toolName, request: { ...operation, query: { method: { literal: 'Open' } } } }
        ]
      },
      validation: { status: 'awaiting_proposal' },
      evidence: { items: [expect.objectContaining({ path: 'records.jsp', line: 3 })] }
    });
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});

it.skipIf(!upstream)(
  'reconciles extracted tools and unresolved requests with the runtime contract',
  async () => {
    const docmost = await reconciledInspection('docmost');
    expect(docmost.tools).toHaveLength(24);
    expect(
      docmost.tools.every(
        (tool: { runtime: { compatible: boolean; blocking: unknown[] } }) =>
          tool.runtime.compatible && tool.runtime.blocking.length === 0
      )
    ).toBe(true);
    expect(docmost.tools[0].runtime.entry).toEqual({
      name: docmost.tools[0].name,
      request: {
        method: 'POST',
        path: '/api/attachments/delete',
        body: { attachmentId: { arg: 'body_attachmentId' } }
      }
    });

    // The one tool of this site binds its URL to the page; the runtime cannot execute it.
    const gitea = await reconciledInspection('gitea');
    expect(gitea.tools[0].runtime).toMatchObject({
      compatible: false,
      blocking: ['path_binding'],
      reason: 'the runtime cannot execute path_binding'
    });
    const search = await reconciledInspection('gitea', { pathContains: '/repo/search' });
    expect(search.totalInterfaces).toBe(1);
    expect(search.interfaces[0]).toMatchObject({
      path: null,
      request: { urlParts: expect.arrayContaining(['/repo/search?count_only=1&uid=']) }
    });
  },
  120_000
);

it.skipIf(!upstream)(
  'lists every catalog entry the runtime cannot execute before checking the graph',
  async () => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const source = join(upstream!, 'examples/gitea');
    const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
    const result = await validateWorkflow({
      source,
      root: upstream,
      args: {
        workflow: await load('workflow.json'),
        evidence: await load('evidence/evidence.json'),
        catalog: {
          tools: [
            ...(await load('catalog.json')).tools,
            // Pasted straight from the extraction, with the compiler's response projection.
            {
              name: 'pasted',
              request: {
                method: 'GET',
                path: '/pasted',
                response: { fields: { data: '' }, mode: 'auto' }
              }
            },
            { name: 'dom', request: { method: 'GET', path_binding: {} } }
          ]
        }
      }
    });
    expect(result).toMatchObject({ status: 'invalid' });
    expect(result.errors).toEqual([
      expect.objectContaining({ stage: 'catalog', code: 'UNKNOWN_KEYS', tool: 'pasted' }),
      expect.objectContaining({ stage: 'catalog', tool: 'dom' })
    ]);
  }
);
