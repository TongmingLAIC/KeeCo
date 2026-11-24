import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { readHostBundle } from '@keeco/plugins/composition';
import {
  checkWorkflowBundle,
  KleinWorkflowHost,
  workflowTrust
} from '@keeco/plugins/klein/host/workflow';
import { SqliteDatabase } from '@keeco/storage';

it('opens the interrupted call checkpoint only for the original owner, session, run and call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'klein-progress-'));
  const file = join(root, 'owner.sqlite');
  let db = await SqliteDatabase.open(file);
  try {
    const legacyReceipt = JSON.stringify({ status: 'completed', steps: [] });
    await db.migrate('klein-mcp-workflows', 1, [
      {
        sql: 'CREATE TABLE klein_mcp_workflows (scope TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, query_digest TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT, waiting_fence INTEGER)'
      }
    ]);
    await db.query(
      "INSERT INTO klein_mcp_workflows(scope,workflow_id,query_digest,status,snapshot) VALUES('old',?,'old','completed',?)",
      [newEntityId(), legacyReceipt]
    );
    const original = new KleinWorkflowHost(db, root);
    await original.initialize();
    expect(
      (await db.query("SELECT snapshot,progress_key FROM klein_mcp_workflows WHERE scope='old'"))
        .rows
    ).toEqual([{ snapshot: legacyReceipt, progress_key: null }]);
    // A host stopped while a call was advancing, before it could persist its final receipt.
    const owner = ['tenant', 'subject', 'session', 'run', 'call'] as const;
    const key = createHash('sha256').update(JSON.stringify(owner)).digest('hex');
    const nodes = ['first', 'second', 'third'].map((id) => ({
      id,
      type: 'read',
      tool: id,
      depends_on: []
    }));
    const workflowId = newEntityId();
    await db.query(
      "INSERT INTO klein_mcp_workflows(scope,workflow_id,query_digest,status,progress_key,progress_nodes) VALUES(?,?,'digest','running',?,?)",
      ['scope', workflowId, key, JSON.stringify(nodes)]
    );
    await mkdir(join(root, workflowId));
    const checkpoint = new DatabaseSync(join(root, workflowId, 'runtime.sqlite'));
    try {
      checkpoint.exec(
        'CREATE TABLE state(id INTEGER PRIMARY KEY,body TEXT); CREATE TABLE events(seq INTEGER PRIMARY KEY,body TEXT)'
      );
      expect(await original.state(...owner)).toEqual({ graph: { nodes }, steps: {}, error: true });
      checkpoint.prepare('INSERT INTO state(id,body) VALUES(1,?)').run(
        JSON.stringify({
          steps: { first: 'completed', second: 'skipped', other: 'completed' },
          outputs: { privateValue: 'page content' },
          handoff: { node: 'third', missing: ['private field'] },
          error: 'private runtime error'
        })
      );
    } finally {
      checkpoint.close();
    }
    await db.close();
    db = await SqliteDatabase.open(file);
    const reopened = new KleinWorkflowHost(db, root);
    await reopened.initialize();
    expect(await reopened.state(...owner)).toEqual({
      graph: { nodes },
      steps: { first: 'completed', second: 'skipped' },
      error: true
    });
    for (const index of owner.keys()) {
      const other: [string, string, string, string, string] = [...owner];
      other[index] = 'other';
      expect(await reopened.state(...other)).toBeNull();
    }
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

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
    const { compileWorkflow } = await import(
      new URL('../packages/plugins/src/modules/klein/compiler/workflow.mjs', import.meta.url).href
    );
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
    const { compileWorkflow } = await import(
      new URL('../packages/plugins/src/modules/klein/compiler/workflow.mjs', import.meta.url).href
    );
    const root = await mkdtemp(join(tmpdir(), 'klein-replay-'));
    try {
      const source = join(upstream!, 'examples', site);
      const expected = JSON.parse(await readFile(join(source, 'package/bundle.json'), 'utf8'));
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
);
