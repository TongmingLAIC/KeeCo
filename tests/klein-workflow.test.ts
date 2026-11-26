import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { readHostBundle } from '@keeco/plugins/composition';
import { checkWorkflowBundle, workflowTrust } from '@keeco/plugins/klein/host/workflow';

const kleinModule = (path: string) =>
  new URL('../packages/plugins/src/modules/klein/' + path, import.meta.url).href;

it('ships the unified workflow inventory and rejects a retired or incomplete candidate offline', async () => {
  const producer = await readHostBundle('klein');
  const trust = workflowTrust(producer);
  const asset = (path: string) =>
    JSON.parse(Buffer.from(producer.supply.files.find((f) => f.path === path)!.content).toString());
  expect(asset('compiler/upstream.lock.json').repository).toBe(
    'https://github.com/TongmingLAIC/MCPWorkflow'
  );
  expect(asset('contracts/catalog.json').tools.map((t: { name: string }) => t.name)).toEqual([
    'klein.inspect',
    'klein.observe',
    'klein.validate',
    'klein.compile',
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
it.skipIf(!upstream)(
  'binds a request for more evidence to the current model adaptation',
  async () => {
    const { compileWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const root = await mkdtemp(join(tmpdir(), 'klein-adaptation-'));
    try {
      const source = join(upstream!, 'examples/gitea');
      const load = async (name: string) => JSON.parse(await readFile(join(source, name), 'utf8'));
      const args = {
        workflow: await load('workflow.json'),
        catalog: await load('catalog.json'),
        evidence: await load('evidence/evidence.json')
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

it.skipIf(!upstream).each(['docmost', 'gitea', 'plane'])(
  'replays the %s proposal and builds the same graph revision as upstream',
  async (site) => {
    const { compileWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const root = await mkdtemp(join(tmpdir(), 'klein-replay-'));
    try {
      const source = join(upstream!, 'examples', site);
      const expected = JSON.parse(await readFile(join(source, 'package/bundle.json'), 'utf8'));
      const proposal = JSON.parse(await readFile(join(source, 'evidence/proposal.json'), 'utf8'));
      const trust = workflowTrust(await readHostBundle('klein'));
      const result = await compileWorkflow({
        source,
        root: upstream,
        output: join(root, 'plugin'),
        profile: { key: site, name: site, version: '1.0.0' },
        args: {},
        assertCurrent: async () => {},
        host: {
          async call(
            name: string,
            { files }: { files: { path: string; contentBase64: string }[] }
          ) {
            expect(name).toBe('plugins.validate');
            const assets = files.map((f) => ({
              path: f.path,
              bytes: Buffer.from(f.contentBase64, 'base64')
            }));
            expect(checkWorkflowBundle(assets, trust).graph).toEqual(expected);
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
      expect(result.bundleRevision).toBe(expected.revision);
      // Saved as evidence/proposal.json, this is what rebuilds the package without a model.
      expect(result.proposal).toEqual({
        bindings: expected.content.bindings,
        evidence_refs: proposal.evidence_refs
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);

it.skipIf(!upstream).each(['docmost', 'gitea', 'plane'])(
  'validates the saved %s proposal without building',
  async (site) => {
    const { validateWorkflow } = await import(kleinModule('compiler/workflow.mjs'));
    const result = await validateWorkflow({
      source: join(upstream!, 'examples', site),
      root: upstream,
      args: {}
    });
    expect(result).toMatchObject({ status: 'valid', errors: [], missing: [] });
    expect(result.nodes.length).toBeGreaterThan(0);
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
      const { plan_sha256, ...evidence } = JSON.parse(
        await readFile(join(source, 'evidence/evidence.json'), 'utf8')
      );
      const file = join(directory, 'evidence/evidence.json');
      const validate = () =>
        validateWorkflow({ source: root, root: upstream, args: { workflowDirectory: 'workflow' } });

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
    expect(plane).toMatchObject({ tools: [], totalTools: 0, totalInterfaces: 64 });
    expect(plane.interfaces).toHaveLength(24);
    expect(plane.nextOffset).toBeNull();
    expect(
      plane.interfaces.every((item) => item.status === 'partial' && item.blockers.length > 0)
    ).toBe(true);
    expect(plane.blockers[0]).toMatchObject({
      reason: 'Unresolved request-like site; may not be an HTTP request',
      interfaces: 63
    });

    const docmost = await extract(example('docmost'));
    expect(docmost.totalTools).toBe(163);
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

it.skipIf(!upstream)(
  'completes what the compiler left of Plane into drafts the runtime accepts',
  async () => {
    // The compiler produced no tool for this site. Its leftovers still answer a path query.
    const cycles = await reconciledInspection('plane', {
      method: 'POST',
      pathContains: '/cycles/'
    });
    expect(cycles.totalInterfaces).toBe(3);
    expect(cycles.interfaces[0]).toMatchObject({
      method: 'POST',
      path: null,
      evidence: { path: 'apps/web/core/services/cycle.service.ts', start: 90 },
      call: {
        callee: 'this.post',
        arguments: ['`/api/workspaces/${workspaceSlug}/projects/${projectId}/cycles/`', 'data']
      },
      draft: {
        compatible: true,
        entry: {
          request: {
            method: 'POST',
            path: '/api/workspaces/{workspaceSlug}/projects/{projectId}/cycles/',
            body: { arg: 'body' }
          }
        }
      }
    });
    expect(
      cycles.interfaces.every((item: { draft?: { compatible: boolean } }) => item.draft?.compatible)
    ).toBe(true);

    // Every tool of the catalog upstream authored for Plane is one of the drafts.
    const leftovers = [
      ...(await reconciledInspection('plane', { limit: 48 })).interfaces,
      ...(await reconciledInspection('plane', { limit: 48, offset: 48 })).interfaces
    ];
    expect(leftovers).toHaveLength(64);
    const drafts = leftovers.flatMap((item) => (item.draft ? [item.draft.entry.request] : []));
    expect(drafts).toHaveLength(54);
    const reference = JSON.parse(
      await readFile(join(upstream!, 'examples/plane/catalog.json'), 'utf8')
    );
    for (const tool of reference.tools) {
      const covered = drafts.some(
        (request) =>
          request.method === tool.request.method &&
          new RegExp(
            '^' +
              request.path
                .split(/(\{[^}]+\})/)
                .map((part: string) =>
                  /^\{[^}]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
                )
                .join('') +
              '$'
          ).test(tool.request.path)
      );
      expect(covered, tool.name).toBe(true);
    }
  },
  120_000
);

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
