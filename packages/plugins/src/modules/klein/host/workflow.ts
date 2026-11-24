import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { readHostBundle, type HostBundle } from '@keeco/plugins/composition';
import type { PluginEngineCall } from '../../../composition/engine-contracts.js';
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
  const lock = JSON.parse(Buffer.from(files.get('compiler/upstream.lock.json')!).toString());
  const hashes = new Map<string, string>();
  for (const [name, digest] of Object.entries(lock.runtimeFiles))
    hashes.set('runtime/' + name, String(digest));
  for (const [path, source] of Object.entries({
    'index.mjs': 'plugin.mjs',
    'runtime/driver.mjs': 'driver.mjs',
    'skills/use-compiled-plugin/SKILL.md': 'SKILL.md'
  }))
    hashes.set(path, sha(files.get('compiler/engine/' + source)!));
  return { hashes, commit: String(lock.commit), compilerSha256: String(lock.compilerSha256) };
}
export function checkWorkflowBundle(
  files: readonly Asset[],
  trust: ReturnType<typeof workflowTrust>
) {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const allowed = new Set([
    ...trust.hashes.keys(),
    'package.json',
    'cordis.patch.yml',
    'provenance.json',
    'contracts/bundle.json',
    'contracts/build.json'
  ]);
  if (files.length !== allowed.size || [...allowed].some((path) => !byPath.has(path)))
    throw Error('klein_workflow_assets_changed');
  for (const [path, digest] of trust.hashes)
    if (sha(byPath.get(path)!) !== digest) throw Error('klein_workflow_code_changed');
  const json = (path: string) => JSON.parse(Buffer.from(byPath.get(path)!).toString());
  const graph = json('contracts/bundle.json'),
    report = json('contracts/build.json'),
    provenance = json('provenance.json');
  const profile = profileSchema.parse(provenance.profile);
  if (profile.key.startsWith('@keeco/') || profile.key.startsWith('keeco-command-'))
    throw Error('klein_workflow_reserved_name');
  if (
    graph.schema !== 'mcp.runtime/2' ||
    !graph.content?.plan ||
    graph.revision !== sha(JSON.stringify(graph.content)) ||
    provenance.schema !== 'keeco.mcpworkflow/2' ||
    provenance.commit !== trust.commit ||
    provenance.bundleRevision !== graph.revision ||
    report.schema !== 'mcp.graph-build/2' ||
    report.workflow_id !== graph.content.plan.id ||
    report.bundle_revision !== graph.revision ||
    report.compiler_sha256 !== trust.compilerSha256 ||
    report.validation !== 'requires_live_acceptance' ||
    !isDeepStrictEqual(
      report.nodes,
      graph.content.plan.nodes.map(
        ({ id, type, tool }: { id: string; type: string; tool: string }) => ({ id, type, tool })
      )
    )
  )
    throw Error('klein_workflow_provenance_changed');
  return { graph, profile };
}
const request = z.strictObject({
  action: z.enum(['start', 'resume']),
  input: z.record(z.string(), z.unknown()).optional(),
  resourceId: z.string().optional()
});
type Snapshot = { status: 'waiting_user' | 'completed'; steps: unknown[] };
/** The task graph as a conversation shows it: each node, what it waits for and what it reads back. */
type GraphNode = {
  id: string;
  type: 'read' | 'form';
  tool: string;
  depends_on: string[];
  verify?: string;
};
function progressKey(
  tenantId: string,
  subjectId: string,
  sessionId: string,
  runId: string,
  callId: string
) {
  return sha(JSON.stringify([tenantId, subjectId, sessionId, runId, callId]));
}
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
    if (!row) return { steps: {} };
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
/** A stopped runtime can confirm finished nodes, even when advance never returned a receipt. */
function interruptedSteps(directory: string, workflowId: string, nodes: GraphNode[]) {
  try {
    const steps: Record<string, unknown> = readRuntimeState(
      join(directory, workflowId, 'runtime.sqlite')
    ).steps;
    return nodes.flatMap(({ id }) => {
      const status = steps[id];
      return status === 'completed' || status === 'skipped' ? [{ id, status }] : [];
    });
  } catch (error) {
    // A crash can leave the checkpoint missing or unreadable. Unconfirmed nodes need review.
    if ((error as NodeJS.ErrnoException).code === 'ERR_SQLITE_ERROR') return [];
    throw error;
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
    }
  >();
  /** Advances that have not returned yet, by the model call waiting on each one. */
  private readonly inFlight = new Map<string, { workflowId: string; nodes: GraphNode[] }>();
  async state(
    tenantId: string,
    subjectId: string,
    sessionId: string,
    runId: string,
    callId: string
  ) {
    const key = progressKey(tenantId, subjectId, sessionId, runId, callId);
    const live = this.inFlight.get(key);
    if (live)
      return {
        graph: { nodes: live.nodes },
        ...readRuntimeState(join(this.directory, live.workflowId, 'runtime.sqlite'))
      };
    const row = (
      await this.db.query(
        'SELECT workflow_id,progress_nodes FROM klein_mcp_workflows WHERE progress_key=?',
        [key]
      )
    ).rows[0];
    if (!row) return null;
    const nodes: GraphNode[] = JSON.parse(String(row.progress_nodes));
    const confirmed = interruptedSteps(this.directory, String(row.workflow_id), nodes);
    return {
      graph: { nodes },
      steps: Object.fromEntries(confirmed.map(({ id, status }) => [id, status])),
      error: true
    };
  }
  handback(tenantId: string, subjectId: string, resourceId: string, fence: number) {
    for (const row of this.pending.values())
      if (
        row.tenantId === tenantId &&
        row.subjectId === subjectId &&
        row.resourceId === resourceId &&
        fence > row.fence
      ) {
        row.returnedFence = fence;
        return {
          sessionId: row.sessionId,
          installationId: row.installationId,
          controlVersion: row.controlVersion
        };
      }
  }
  private readonly pageOwners = new WeakMap<Page, string>();
  private readonly busy = new Set<string>();
  constructor(
    private readonly db: SqliteDatabase,
    private readonly directory: string
  ) {}
  async initialize() {
    await applyDomainMigrations(this.db, 'klein-mcp-workflows', [
      {
        version: 1,
        statements: [
          {
            sql: 'CREATE TABLE klein_mcp_workflows (scope TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, query_digest TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT, waiting_fence INTEGER)'
          }
        ]
      },
      {
        version: 2,
        statements: [
          { sql: 'ALTER TABLE klein_mcp_workflows ADD COLUMN progress_key TEXT' },
          { sql: 'ALTER TABLE klein_mcp_workflows ADD COLUMN progress_nodes TEXT' },
          {
            sql: 'CREATE UNIQUE INDEX klein_mcp_workflow_progress ON klein_mcp_workflows(progress_key) WHERE progress_key IS NOT NULL'
          }
        ]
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
        run: async (call: PluginEngineCall, page: Page, check: () => Promise<void>) => {
          const args = request.parse(call.arguments),
            bind = call.browserBinding,
            session = call.invocation.sessionId;
          if (!bind || !session) throw Error('klein_workflow_binding_required');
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
          const live = progressKey(
            call.invocation.principal.tenantId,
            call.invocation.principal.subjectId,
            session,
            call.invocation.runId,
            call.invocation.callId
          );
          try {
            const row = (
              await this.db.query('SELECT * FROM klein_mcp_workflows WHERE scope=?', [scope])
            ).rows[0];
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
                steps: interruptedSteps(this.directory, String(row.workflow_id), nodes),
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
            if (active.page !== page) throw Error('klein_workflow_page_changed');
            const returnedFence = this.pending.get(scope)?.returnedFence;
            if (
              row?.status === 'waiting_user' &&
              (args.action !== 'resume' ||
                returnedFence === undefined ||
                bind.fence < returnedFence)
            )
              return JSON.parse(String(row.snapshot));
            // Bind the call before running any step so an interruption, including host exit,
            // can still be traced to its own runtime checkpoint.
            await this.db.query(
              'UPDATE klein_mcp_workflows SET progress_key=?,progress_nodes=? WHERE scope=? AND workflow_id=?',
              [live, JSON.stringify(nodes), scope, active.workflowId]
            );
            this.inFlight.set(live, {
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
            const result = { ...state, resourceId: bind.resourceId, graph: { nodes } };
            await this.db.query(
              'UPDATE klein_mcp_workflows SET status=?,snapshot=?,waiting_fence=?,progress_key=NULL,progress_nodes=NULL WHERE scope=?',
              [
                state.status,
                JSON.stringify(result),
                state.status === 'waiting_user' ? bind.fence : null,
                scope
              ]
            );
            if (state.status === 'waiting_user' && call.invocation.tool?.plugin)
              this.pending.set(scope, {
                tenantId: call.invocation.principal.tenantId,
                subjectId: call.invocation.principal.subjectId,
                sessionId: session,
                installationId: call.installationId,
                controlVersion: call.invocation.tool.plugin.installationControlVersion,
                resourceId: bind.resourceId,
                fence: bind.fence
              });
            else this.pending.delete(scope);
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
