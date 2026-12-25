import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { readHostBundle, type HostBundle } from '@keeco/plugins/composition';
import type { PluginEngineCall } from '@keeco/plugin-platform/composition/portable';
import type { Page } from 'playwright';
import { z } from 'zod';

type Asset = { path: string; bytes: Uint8Array };
const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const profileSchema = z.strictObject({
  key: z
    .string()
    .max(128)
    .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/),
  name: z.string().min(1).max(128),
  version: z.string().regex(/^\d+\.\d+\.\d+$/)
});

export function workflowTrust(producer: HostBundle) {
  const files = new Map(producer.supply.files.map((f) => [f.path, f.content]));
  const lock = JSON.parse(Buffer.from(files.get('compiler/upstream.lock.json')!).toString()) as {
    commit: string;
    compilerSha256: string;
    runtimeFiles: Record<string, string>;
  };
  return new Map([
    [
      lock.commit,
      {
        compilerSha256: lock.compilerSha256,
        hashes: new Map([
          ...Object.entries(lock.runtimeFiles).map(
            ([name, digest]) => ['runtime/' + name, digest] as const
          ),
          ...Object.entries({
            'index.mjs': 'plugin.mjs',
            'runtime/driver.mjs': 'driver.mjs',
            'skills/use-compiled-plugin/SKILL.md': 'SKILL.md'
          }).map(([path, source]) => [path, sha(files.get('compiler/engine/' + source)!)] as const)
        ])
      }
    ]
  ]);
}
export function checkWorkflowBundle(
  files: readonly Asset[],
  trust: ReturnType<typeof workflowTrust>
) {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const documents = [
    'package.json',
    'cordis.patch.yml',
    'provenance.json',
    'contracts/bundle.json',
    'contracts/build.json'
  ];
  if (documents.some((path) => !byPath.has(path))) throw Error('klein_workflow_assets_changed');
  const json = (path: string) => JSON.parse(Buffer.from(byPath.get(path)!).toString());
  const provenance = json('provenance.json');
  const version = trust.get(provenance?.commit);
  if (!version || provenance.schema !== 'keeco.mcpworkflow/2')
    throw Error('klein_workflow_provenance_changed');
  const standard = byPath.has('keeco.yaml');
  if (standard !== (provenance.manifest === 'keeco.dev/v1alpha1'))
    throw Error('klein_workflow_provenance_changed');
  if (standard) documents.push('keeco.yaml', 'contracts/operations.json');
  const allowed = new Set([...version.hashes.keys(), ...documents]);
  if (files.length !== allowed.size || [...allowed].some((path) => !byPath.has(path)))
    throw Error('klein_workflow_assets_changed');
  for (const [path, digest] of version.hashes)
    if (sha(byPath.get(path)!) !== digest) throw Error('klein_workflow_code_changed');
  const graph = json('contracts/bundle.json'),
    report = json('contracts/build.json');
  const profile = profileSchema.parse(provenance.profile);
  if (profile.key.startsWith('@keeco/') || profile.key.startsWith('keeco-command-'))
    throw Error('klein_workflow_reserved_name');
  if (
    graph.schema !== 'mcp.runtime/2' ||
    !graph.content?.plan ||
    graph.revision !== sha(JSON.stringify(graph.content)) ||
    provenance.bundleRevision !== graph.revision ||
    report.schema !== 'mcp.graph-build/2' ||
    report.workflow_id !== graph.content.plan.id ||
    report.bundle_revision !== graph.revision ||
    report.compiler_sha256 !== version.compilerSha256 ||
    report.validation !== 'requires_live_acceptance' ||
    !isDeepStrictEqual(
      report.nodes,
      graph.content.plan.nodes.map(
        ({ id, type, tool }: { id: string; type: string; tool: string }) => ({ id, type, tool })
      )
    )
  )
    throw Error('klein_workflow_provenance_changed');
  return { graph, profile, standard };
}
const request = z.strictObject({
  action: z.enum(['start', 'resume']),
  input: z.record(z.string(), z.unknown()).optional(),
  resourceId: z.string().optional()
});
type Snapshot = {
  status: 'waiting_user' | 'completed';
  steps: unknown[];
  handoff?: { id: string; node: string } | null;
};
/** The task graph as a conversation shows it: each node, what it waits for and what it reads back. */
type GraphNode = {
  id: string;
  type: 'read' | 'form';
  tool: string;
  depends_on: string[];
  verify?: string;
};
// The runtime also stores form values, outputs and request arguments in these rows.
// Select only the fields the conversation needs, from one SQLite snapshot.
function readRuntimeState(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db
      .prepare(
        `
      SELECT json_extract(s.body, '$.state') AS state, json_extract(s.body, '$.steps') AS steps,
        json_extract(s.body, '$.handoff.node') AS node, json_extract(s.body, '$.handoff.missing') AS missing,
        json_extract(s.body, '$.handoff.reason') AS reason, json_extract(s.body, '$.error') IS NOT NULL AS failed,
        json_extract(e.body, '$.type') AS eventType, json_extract(e.body, '$.node') AS eventNode
      FROM state s LEFT JOIN events e ON e.seq = (SELECT MAX(seq) FROM events) WHERE s.id=1
    `
      )
      .get();
    if (!row) return {};
    return {
      state: row.state,
      steps: typeof row.steps === 'string' ? JSON.parse(row.steps) : {},
      ...(typeof row.node === 'string'
        ? {
            handoff: {
              node: row.node,
              reason: row.reason,
              missing: typeof row.missing === 'string' ? JSON.parse(row.missing) : []
            }
          }
        : {}),
      ...(row.failed ? { error: true } : {}),
      ...(row.eventType
        ? { lastEvent: { type: row.eventType, ...(row.eventNode ? { node: row.eventNode } : {}) } }
        : {})
    };
  } finally {
    db.close();
  }
}
type Driver = {
  dispose(): Promise<void>;
  requestTakeover(): void;
  advance(args: z.infer<typeof request>, check: () => Promise<void>): Promise<Snapshot>;
};
type Start = (
  page: Page,
  directory: string,
  bundle: unknown,
  check: () => Promise<void>
) => Promise<Driver>;

export class KleinWorkflowHost {
  private readonly advancing = new Map<
    string,
    { tenantId: string; subjectId: string; driver: Driver; settled: Promise<void> }
  >();
  async requestTakeover(tenantId: string, subjectId: string, resourceId: string) {
    const active = this.advancing.get(resourceId);
    if (!active || active.tenantId !== tenantId || active.subjectId !== subjectId) return;
    active.driver.requestTakeover();
    // Give the graph a chance to yield before submit. A stalled site must still
    // allow the user to take the lease and interrupt the active operation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        active.settled,
        new Promise<void>((done) => {
          timer = setTimeout(done, 2000);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private readonly sessions = new Map<string, { driver: Driver; page: Page; workflowId: string }>();
  private readonly pending = new Map<
    string,
    {
      tenantId: string;
      subjectId: string;
      resourceId: string;
      sessionId: string;
      installationId: string;
      controlVersion: number;
      fence: number;
      returnedFence?: number;
      resume?: () => Promise<unknown>;
      form?: {
        handoffId: string;
        nodeId: string;
        selector: string;
        url: string;
        document: Promise<number | undefined>;
      };
    }
  >();
  /** Advances that have not returned yet, by the model call waiting on each one. */
  private readonly inFlight = new Map<
    string,
    {
      tenantId: string;
      subjectId: string;
      sessionId: string;
      workflowId: string;
      nodes: GraphNode[];
    }
  >();
  /** Live view for the caller of an advance in progress; null once the call has returned. */
  async state(
    tenantId: string,
    subjectId: string,
    sessionId: string,
    runId: string,
    callId: string
  ) {
    const live = this.inFlight.get(`${runId}:${callId}`);
    if (!live) {
      const row = (
        await this.db.query(
          `SELECT w.* FROM klein_mcp_workflows w JOIN klein_workflow_calls c ON c.workflow_id=w.workflow_id
         WHERE c.run_id=? AND c.call_id=? AND w.tenant_id=? AND w.subject_id=? AND w.session_id=?`,
          [runId, callId, tenantId, subjectId, sessionId]
        )
      ).rows[0];
      if (!row?.snapshot) return null;
      const result = JSON.parse(String(row.snapshot));
      if (row.resume_status === 'failed')
        return {
          result: {
            status: 'needs_review',
            previous: result,
            graph: result.graph,
            message: '交还后的续跑已停止：' + String(row.resume_error)
          }
        };
      if (row.status !== 'completed' && !this.sessions.has(String(row.scope)))
        return {
          result: {
            status: 'needs_review',
            previous: result,
            graph: result.graph,
            message: '工作流已中断。已保存的节点不会重放，请先核对原网页记录。'
          }
        };
      if (row.resume_status === 'running')
        return {
          graph: result.graph,
          ...readRuntimeState(join(this.directory, String(row.workflow_id), 'runtime.sqlite'))
        };
      return { result };
    }
    if (
      !live ||
      live.tenantId !== tenantId ||
      live.subjectId !== subjectId ||
      live.sessionId !== sessionId
    )
      return null;
    // The graph is known before the runtime opens its database, so nodes are listed from the start.
    return {
      graph: { nodes: live.nodes },
      ...readRuntimeState(join(this.directory, live.workflowId, 'runtime.sqlite'))
    };
  }
  async prepareHandback(tenantId: string, subjectId: string, resourceId: string, fence: number) {
    const pending = this.pendingHandback(tenantId, subjectId, resourceId, fence);
    if (!pending) return false;
    await this.db.query(
      "INSERT INTO klein_workflow_returns VALUES (?,?,?,?,'prepared',NULL) ON CONFLICT DO NOTHING",
      [newEntityId(), pending[0], resourceId, fence]
    );
    return true;
  }
  async isHandbackPrepared(tenantId: string, subjectId: string, resourceId: string, fence: number) {
    const pending = this.pendingHandback(tenantId, subjectId, resourceId, fence);
    if (!pending) return false;
    const result = await this.db.query(
      "SELECT id FROM klein_workflow_returns WHERE scope=? AND resource_id=? AND fence=? AND status='prepared'",
      [pending[0], resourceId, fence]
    );
    return result.rows.length === 1;
  }
  private pendingHandback(tenantId: string, subjectId: string, resourceId: string, fence: number) {
    return [...this.pending].find(
      ([, row]) =>
        row.tenantId === tenantId &&
        row.subjectId === subjectId &&
        row.resourceId === resourceId &&
        row.fence <= fence
    );
  }
  async handback(
    tenantId: string,
    subjectId: string,
    resourceId: string,
    fence: number,
    execute = false
  ) {
    for (const [scope, row] of this.pending)
      if (
        row.tenantId === tenantId &&
        row.subjectId === subjectId &&
        row.resourceId === resourceId &&
        fence > row.fence
      ) {
        let id: string | undefined;
        if (execute) {
          const [_, claimed] = await this.db.transaction([
            {
              sql: `UPDATE klein_mcp_workflows SET returned_fence=?,resume_status='queued'
                    WHERE scope=? AND EXISTS (
                      SELECT 1 FROM klein_workflow_returns
                      WHERE scope=? AND resource_id=? AND fence=? AND status='prepared'
                    )`,
              params: [fence, scope, scope, resourceId, fence - 1]
            },
            {
              sql: `UPDATE klein_workflow_returns SET status='queued'
                    WHERE scope=? AND resource_id=? AND fence=? AND status='prepared' RETURNING id`,
              params: [scope, resourceId, fence - 1]
            }
          ]);
          const receipt = claimed?.rows[0];
          if (!receipt) continue;
          id = String(receipt.id);
        } else {
          await this.db.query(
            'UPDATE klein_mcp_workflows SET returned_fence=?,resume_status=NULL WHERE scope=?',
            [fence, scope]
          );
        }
        row.returnedFence = fence;
        if (id && row.resume && !this.resuming.has(scope)) {
          this.resuming.add(scope);
          const resume = row.resume;
          const task = (async () => {
            await this.db.query(
              "UPDATE klein_mcp_workflows SET resume_status='running' WHERE scope=?",
              [scope]
            );
            try {
              const receipt = await resume();
              await this.db.query(
                "UPDATE klein_workflow_returns SET status='settled',receipt=? WHERE id=?",
                [JSON.stringify(receipt), id]
              );
              await this.db.query(
                "UPDATE klein_mcp_workflows SET resume_status='settled' WHERE scope=?",
                [scope]
              );
            } catch (error) {
              await this.db.query(
                "UPDATE klein_workflow_returns SET status='failed',receipt=? WHERE id=?",
                [
                  JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
                  id
                ]
              );
              await this.db.query(
                "UPDATE klein_mcp_workflows SET resume_status='failed',resume_error=? WHERE scope=?",
                [error instanceof Error ? error.message : String(error), scope]
              );
            }
          })().finally(() => this.resuming.delete(scope));
          this.returns.add(task);
          void task.finally(() => this.returns.delete(task)).catch(() => {});
        }
        return {
          sessionId: row.sessionId,
          installationId: row.installationId,
          controlVersion: row.controlVersion
        };
      }
  }
  private readonly resuming = new Set<string>();
  private readonly returns = new Set<Promise<void>>();
  async locateWaitingForm(
    tenantId: string,
    subjectId: string,
    sessionId: string,
    resourceId: string,
    nodeId: string,
    handoffId: string
  ): Promise<boolean> {
    if (this.advancing.has(resourceId)) return false;
    for (const [scope, row] of this.pending) {
      const form = row.form;
      if (
        row.tenantId !== tenantId ||
        row.subjectId !== subjectId ||
        row.sessionId !== sessionId ||
        row.resourceId !== resourceId ||
        row.returnedFence !== undefined ||
        form?.nodeId !== nodeId ||
        form.handoffId !== handoffId
      )
        continue;
      const page = this.sessions.get(scope)?.page;
      if (!page || page.isClosed() || page.url() !== form.url) return false;
      const document = await form.document;
      if (
        document === undefined ||
        this.pending.get(scope) !== row ||
        row.returnedFence !== undefined ||
        this.advancing.has(resourceId)
      )
        return false;
      // Only reveal the live handoff form. The package supplies the selector and the
      // running workflow supplies the exact page, including any resolved route parameters.
      return page
        .evaluate(
          ({ selector, url, document }) => {
            if (globalThis.location.href !== url || globalThis.performance.timeOrigin !== document)
              return false;
            const elements = [...globalThis.document.querySelectorAll(selector)].filter(
              (element) => element.getClientRects().length > 0
            );
            if (elements.length !== 1) return false;
            elements[0]!.scrollIntoView({ block: 'start', inline: 'nearest' });
            return true;
          },
          { selector: form.selector, url: form.url, document }
        )
        .catch(() => false);
    }
    return false;
  }
  private readonly pageOwners = new WeakMap<Page, string>();
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly directory: string
  ) {}
  async initialize() {
    const version = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'klein-mcp-workflows'
        ])
      ).rows[0]?.version ?? 0
    );
    if (version < 1)
      await this.db.migrate('klein-mcp-workflows', 1, [
        {
          sql: 'CREATE TABLE klein_mcp_workflows (scope TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, query_digest TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT, waiting_fence INTEGER)'
        }
      ]);
    if (version < 2)
      await this.db.migrate('klein-mcp-workflows', 2, [
        ...[
          'owner_scope TEXT',
          'tenant_id TEXT',
          'subject_id TEXT',
          'session_id TEXT',
          'returned_fence INTEGER',
          'resume_status TEXT',
          'resume_error TEXT'
        ].map((column) => ({
          sql: 'ALTER TABLE klein_mcp_workflows ADD COLUMN ' + column
        })),
        { sql: 'CREATE INDEX klein_workflow_owner ON klein_mcp_workflows(owner_scope)' },
        {
          sql: 'CREATE TABLE klein_workflow_calls (run_id TEXT NOT NULL, call_id TEXT NOT NULL, workflow_id TEXT NOT NULL, PRIMARY KEY(run_id,call_id))'
        }
      ]);
    await this.db.migrate('klein-workflow-returns', 1, [
      {
        sql: 'CREATE TABLE klein_workflow_returns (id TEXT PRIMARY KEY, scope TEXT NOT NULL, resource_id TEXT NOT NULL, fence INTEGER NOT NULL, status TEXT NOT NULL, receipt TEXT, UNIQUE(scope,resource_id,fence))'
      }
    ]);
  }
  async mount(files: readonly Asset[]) {
    const { graph } = checkWorkflowBundle(files, workflowTrust(await readHostBundle('klein')));
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = await mkdtemp(join(this.directory, 'assets-'));
    const owned = new Set<string>();
    try {
      for (const f of files.filter((f) => f.path.startsWith('runtime/'))) {
        const target = join(path, f.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, f.bytes, { flag: 'wx', mode: 0o600 });
      }
      // Resolve the host's reviewed Ajv dependency, including in packaged desktop deployments.
      await mkdir(join(path, 'node_modules/ajv'), { recursive: true });
      await writeFile(
        join(path, 'node_modules/ajv/index.js'),
        'module.exports = require(' +
          JSON.stringify(createRequire(import.meta.url).resolve('ajv')) +
          ')'
      );
      const { loadGraphPackage } = await import(
        pathToFileURL(join(path, 'runtime/package.mjs')).href
      );
      loadGraphPackage(graph);
      const nodes: GraphNode[] = graph.content.plan.nodes.map(
        (node: {
          id: string;
          type: 'read' | 'form';
          tool: string;
          depends_on?: string[];
          verify?: { tool: string };
        }) => ({
          id: node.id,
          type: node.type,
          tool: node.tool,
          depends_on: node.depends_on ?? [],
          ...(node.verify ? { verify: node.verify.tool } : {})
        })
      );
      const { ajv } = await import(pathToFileURL(join(path, 'runtime/contract.mjs')).href);
      const validateInput = ajv.compile(graph.content.plan.input_schema);
      const start: Start = (await import(pathToFileURL(join(path, 'runtime/driver.mjs')).href))
        .openWorkflow;
      return {
        run: async (
          call: PluginEngineCall,
          page: Page,
          check: () => Promise<void>,
          resume?: () => Promise<unknown>
        ) => {
          const args = request.parse(call.arguments),
            bind = call.browserBinding,
            session = call.invocation.sessionId;
          if (!bind || !session) throw Error('klein_workflow_binding_required');
          const ownerScope = sha(
            JSON.stringify([
              call.invocation.principal.tenantId,
              call.invocation.principal.subjectId,
              call.installationId,
              call.invocation.tool?.plugin?.packageDigest,
              session
            ])
          );
          const scope = sha(
            JSON.stringify([
              call.invocation.principal.tenantId,
              call.invocation.principal.subjectId,
              call.installationId,
              call.invocation.tool?.plugin?.packageDigest,
              session,
              bind.resourceId
            ])
          );
          if (
            (this.pageOwners.has(page) && this.pageOwners.get(page) !== scope) ||
            this.busy.has(scope)
          )
            throw Error('klein_workflow_busy');
          this.busy.add(scope);
          this.pageOwners.set(page, scope);
          const live = `${call.invocation.runId}:${call.invocation.callId}`;
          try {
            const row = (
              await this.db.query('SELECT * FROM klein_mcp_workflows WHERE scope=?', [scope])
            ).rows[0];
            const unfinished =
              !row &&
              (
                await this.db.query(
                  "SELECT snapshot FROM klein_mcp_workflows WHERE owner_scope=? AND status!='completed' LIMIT 1",
                  [ownerScope]
                )
              ).rows[0];
            if (unfinished)
              return {
                status: 'needs_review',
                graph: { nodes },
                message: '此会话已有未完成的工作流。请核对原网页记录，不能换标签重新提交。',
                previous: unfinished.snapshot ? JSON.parse(String(unfinished.snapshot)) : null
              };
            const current = this.sessions.get(scope);
            const queryDigest =
              args.action === 'start'
                ? sha(JSON.stringify([call.invocation.runId, args.input ?? {}]))
                : null;
            if (
              row?.status === 'completed' &&
              (args.action !== 'start' || queryDigest === row.query_digest)
            )
              return JSON.parse(String(row.snapshot));
            if (row && row.status !== 'completed' && !current)
              return {
                status: 'needs_review',
                graph: { nodes },
                message: '工作流已中断。请在原网页核对已保存记录。',
                previous: row.snapshot ? JSON.parse(String(row.snapshot)) : null
              };
            let active = current;
            if (!active) {
              if (args.action !== 'start') throw Error('请使用 start 开始工作流。');
              if (!validateInput(args.input ?? {}))
                throw Error('INVALID_INPUT: ' + ajv.errorsText(validateInput.errors));
              const workflowId = newEntityId();
              await this.db.query(
                "INSERT INTO klein_mcp_workflows(scope,workflow_id,query_digest,status) VALUES(?,?,?,?) ON CONFLICT(scope) DO UPDATE SET workflow_id=excluded.workflow_id,query_digest=excluded.query_digest,status=excluded.status,snapshot=NULL,waiting_fence=NULL WHERE klein_mcp_workflows.status='completed'",
                [scope, workflowId, queryDigest, 'running']
              );
              const claimed = (
                await this.db.query('SELECT workflow_id FROM klein_mcp_workflows WHERE scope=?', [
                  scope
                ])
              ).rows[0];
              if (claimed?.workflow_id !== workflowId) throw Error('klein_workflow_busy');
              try {
                active = {
                  driver: await start(page, join(this.directory, workflowId), graph, check),
                  page,
                  workflowId
                };
              } catch (error) {
                // No workflow command can submit a form before start returns.
                await this.db.query(
                  'DELETE FROM klein_mcp_workflows WHERE scope=? AND workflow_id=?',
                  [scope, workflowId]
                );
                throw error;
              }
              this.sessions.set(scope, active);
              owned.add(scope);
            }
            await this.db.query(
              'UPDATE klein_mcp_workflows SET owner_scope=?,tenant_id=?,subject_id=?,session_id=? WHERE scope=?',
              [
                ownerScope,
                call.invocation.principal.tenantId,
                call.invocation.principal.subjectId,
                session,
                scope
              ]
            );
            await this.db.query(
              'INSERT INTO klein_workflow_calls VALUES (?,?,?) ON CONFLICT DO NOTHING',
              [call.invocation.runId, call.invocation.callId, active.workflowId]
            );
            if (active.page !== page) throw Error('klein_workflow_page_changed');
            const returnedFence = this.pending.get(scope)?.returnedFence;
            if (
              row?.status === 'waiting_user' &&
              (args.action !== 'resume' ||
                returnedFence === undefined ||
                bind.fence < returnedFence)
            )
              return JSON.parse(String(row.snapshot));
            // The conversation may watch this advance until the call returns.
            this.inFlight.set(live, {
              tenantId: call.invocation.principal.tenantId,
              subjectId: call.invocation.principal.subjectId,
              sessionId: session,
              workflowId: active.workflowId,
              nodes
            });
            const settled = new Promise<void>((resolve) => {
              call.afterBrowserRelease = resolve;
            });
            const advance = {
              tenantId: call.invocation.principal.tenantId,
              subjectId: call.invocation.principal.subjectId,
              driver: active.driver,
              settled
            };
            this.advancing.set(bind.resourceId, advance);
            void settled.then(() => {
              if (this.advancing.get(bind.resourceId) === advance)
                this.advancing.delete(bind.resourceId);
            });
            const state = await active.driver.advance(args, check);
            const result = {
              ...state,
              workflowId: active.workflowId,
              resourceId: bind.resourceId,
              graph: { nodes }
            };
            const handoff = state.status === 'waiting_user' ? state.handoff : null;
            const selector = handoff ? graph.content.bindings.nodes[handoff.node]?.form : undefined;
            const form =
              handoff && typeof selector === 'string'
                ? {
                    handoffId: handoff.id,
                    nodeId: handoff.node,
                    selector,
                    url: page.url(),
                    document: page
                      .evaluate(() => globalThis.performance.timeOrigin)
                      .catch(() => undefined)
                  }
                : undefined;
            await this.db.query(
              'UPDATE klein_mcp_workflows SET status=?,snapshot=?,waiting_fence=? WHERE scope=?',
              [
                state.status,
                JSON.stringify(result),
                state.status === 'waiting_user' ? bind.fence : null,
                scope
              ]
            );
            if (state.status === 'waiting_user' && call.invocation.tool?.plugin) {
              this.pending.set(scope, {
                tenantId: call.invocation.principal.tenantId,
                subjectId: call.invocation.principal.subjectId,
                sessionId: session,
                installationId: call.installationId,
                controlVersion: call.invocation.tool.plugin.installationControlVersion,
                resourceId: bind.resourceId,
                fence: bind.fence,
                ...(resume ? { resume } : {}),
                ...(form ? { form } : {})
              });
            } else this.pending.delete(scope);
            if (state.status === 'completed') {
              await active.driver.dispose();
              this.pageOwners.delete(active.page);
              this.sessions.delete(scope);
              this.pending.delete(scope);
              owned.delete(scope);
            }
            return result;
          } catch (error) {
            const active = this.sessions.get(scope);
            if (active) {
              await active.driver.dispose();
              this.pageOwners.delete(active.page);
              this.sessions.delete(scope);
              this.pending.delete(scope);
              owned.delete(scope);
            }
            throw error;
          } finally {
            this.inFlight.delete(live);
            this.busy.delete(scope);
            if (!this.sessions.has(scope)) this.pageOwners.delete(page);
          }
        },
        dispose: async () => {
          await Promise.allSettled([...this.returns]);
          for (const key of owned) {
            const active = this.sessions.get(key);
            if (active) {
              await active.driver.dispose();
              this.pageOwners.delete(active.page);
            }
            this.sessions.delete(key);
            this.pending.delete(key);
          }
          await rm(path, { recursive: true, force: true });
        }
      };
    } catch (error) {
      await rm(path, { recursive: true, force: true });
      throw error;
    }
  }
}
