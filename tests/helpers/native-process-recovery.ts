import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  LocalTrustedTarget,
  PgRunStore,
  ScriptedModelAdapter,
  builtinTestCapabilities
} from '@keeco/agent-runtime';
import { buildExecutionBinding, modelSemanticDigest } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { foldInputProcessing } from '@keeco/harness';
import type { SessionEvent } from '@keeco/harness/runtime/session';
import { SessionSeq } from '@keeco/harness/runtime/session';
import { createUserMessage } from '@keeco/harness/runtime/types';
import { nativeToolRecoveryPlan } from '../../packages/execution-plane/src/harness/native-tool-recovery.js';
import type { NativeProcessScenario } from '../fixtures/native-process-recovery.js';
import { dropTestSchema, migrateTestSchema } from './bounded-test-database.js';
import { runApproval } from './permission-policy.js';

const configPath = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');
type Message = {
  kind: string;
  boundary?: string;
  callId?: string;
  error?: string;
  pid: number;
  settlement?: { settled: boolean; outcome: string };
};
interface Worker {
  child: ChildProcess;
  next(): Promise<Message>;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export type NativeRecoveryGroup = 'admission' | 'model' | 'tools' | 'continuation';

function recoveryModeGroup(mode: string): NativeRecoveryGroup {
  if (mode.startsWith('model-') || mode.startsWith('failed-model-')) return 'model';
  if (mode.startsWith('tool-')) return 'tools';
  return 'continuation';
}

// Every file owns its schema and child processes. Test bodies and real lease
// expiry checks are shared without reusing state between partitions.
export function nativeProcessRecoveryTests(group: NativeRecoveryGroup) {
  const schema = `nativecrash_${randomUUID().replaceAll('-', '')}`;
  describe.skipIf(!existsSync(configPath))(
    'native recovery across killed OS processes (PostgreSQL)',
    () => {
      let pool: Pool;
      let store: PgRunStore;
      let ledger: PgRunLedgerPort;
      const workers = new Set<Worker>();
      beforeAll(async () => {
        const loaded = await loadConfig(configPath);
        if (!loaded.database) throw new Error('Integration database is not configured');
        pool = createPool({ ...loaded.database, schema, maxConnections: 3 }, () => undefined);
        await migrateTestSchema(pool, schema);
        await pool.query(
          `CREATE TABLE native_crash_effects(id bigserial PRIMARY KEY,run_id text NOT NULL,pid integer NOT NULL,kind text NOT NULL,body jsonb NOT NULL)`
        );
        await pool.query(
          `CREATE TABLE native_crash_material(run_id text PRIMARY KEY,content text NOT NULL,revision integer NOT NULL)`
        );
        await pool.query(
          `CREATE TABLE native_crash_children(run_id text NOT NULL,call_id text NOT NULL,ready boolean NOT NULL DEFAULT false,PRIMARY KEY(run_id,call_id))`
        );
        store = new PgRunStore(pool);
        ledger = new PgRunLedgerPort(pool, { canCommitResource });
      });
      afterEach(async () => {
        await Promise.all(
          [...workers].map(async (worker) => {
            if (worker.child.exitCode === null && worker.child.signalCode === null)
              worker.child.kill('SIGKILL');
            await worker.exit;
            workers.delete(worker);
          })
        );
      });
      afterAll(async () => {
        await dropTestSchema(pool, schema);
        await pool.end();
      });

      function launch(scenario: Omit<NativeProcessScenario, 'schema'>): Worker {
        const child = fork(
          resolve('tests/fixtures/native-process-recovery.ts'),
          [JSON.stringify({ ...scenario, schema })],
          {
            execPath: process.execPath,
            execArgv: ['--import', 'tsx'],
            silent: true
          }
        );
        let diagnostics = '';
        child.stdout?.on('data', (data: Buffer) => {
          diagnostics = (diagnostics + data.toString()).slice(-6000);
        });
        child.stderr?.on('data', (data: Buffer) => {
          diagnostics = (diagnostics + data.toString()).slice(-6000);
        });
        const messages: Message[] = [];
        let notify: (() => void) | undefined;
        let exited = false;
        child.on('message', (message) => {
          messages.push(message as Message);
          notify?.();
        });
        const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolveExit, reject) => {
            child.once('error', reject);
            child.once('exit', (code, signal) => {
              exited = true;
              notify?.();
              resolveExit({ code, signal });
            });
          }
        );
        const worker: Worker = {
          child,
          exit,
          next: async () => {
            if (!messages.length && !exited)
              await new Promise<void>((resolveMessage, reject) => {
                const timer = setTimeout(() => {
                  notify = undefined;
                  reject(new Error(`Child IPC timeout: ${diagnostics}`));
                }, 15000);
                notify = () => {
                  clearTimeout(timer);
                  notify = undefined;
                  resolveMessage();
                };
              });
            const message = messages.shift();
            if (!message) throw new Error(`Child exited before a barrier: ${diagnostics}`);
            if (!scenario.resume && message.kind === 'refused')
              throw new Error(
                `Child refused before ${scenario.boundary}: ${JSON.stringify(message)}`
              );
            return message;
          }
        };
        workers.add(worker);
        return worker;
      }

      async function expectUnrecoverable(
        runId: string,
        before: Awaited<ReturnType<typeof ledger.loadCorrelations>>
      ) {
        expect(await store.getRun(runId)).toMatchObject({
          status: 'failed',
          failure: { code: 'recovery_unavailable' }
        });
        const after = await ledger.loadCorrelations(runId);
        expect(after.filter((call) => call.providerOrTool === 'bridge-settlement')).toEqual([
          expect.objectContaining({
            callId: `bridge:${runId}:settlement`,
            dispatchState: 'completed',
            receipt: { outcome: 'failed' }
          })
        ]);
        const external = after.filter((call) => call.providerOrTool !== 'bridge-settlement');
        expect(external.map((call) => call.callId).sort()).toEqual(
          before.map((call) => call.callId).sort()
        );
        return external;
      }

      async function killAndExpire(worker: Worker, runId: string) {
        expect(worker.child.kill('SIGKILL')).toBe(true);
        expect(await worker.exit).toEqual({ code: null, signal: 'SIGKILL' });
        // Observe the real remaining DB lease. No graceful release, timestamp
        // rewrites, reconstructed log or copied in-memory state enters recovery.
        const deadline = Date.now() + 10000;
        while (true) {
          const lease = await pool.query<{ ms: number; expired: boolean; released: boolean }>(
            `SELECT GREATEST(0,EXTRACT(EPOCH FROM lease_expires_at-clock_timestamp())*1000)::float AS ms,
         lease_expires_at<=clock_timestamp() AS expired,released_at IS NOT NULL AS released
         FROM agent_session_mappings WHERE run_id=$1`,
            [runId]
          );
          expect(lease.rows[0]!.released).toBe(false);
          if (lease.rows[0]!.expired) return;
          if (Date.now() >= deadline) throw new Error('Killed writer lease has not expired');
          // A renewal already in flight can become visible after process exit.
          // Wait for authoritative expiry rather than trusting a single estimate.
          await delay(Math.max(50, Math.min(1500, Math.ceil(lease.rows[0]!.ms) + 50)));
        }
      }

      if (group === 'admission') {
        it.each(['allow', 'deny', 'correction', 'child-wait'] as const)(
          'reclaims a sealed PG resource call through the native bridge after writer death (%s)',
          async (mode) => {
            const runId = newEntityId();
            const principal = {
              tenantId: 'native-process-tenant',
              workspaceId: 'native-process-workspace',
              subject: { kind: 'user' as const, id: newEntityId() },
              source: 'trusted-local' as const,
              delegatedBy: null
            };
            const resourceCapability =
              mode === 'child-wait'
                ? ('agent.executePlan' as const)
                : mode === 'allow'
                  ? ('workspace.files.write' as const)
                  : ('memory.write' as const);
            const budget = { maxCalls: 8, maxAttemptsPerCall: 1, runDeadlineMs: 120000 };
            const binding = buildExecutionBinding({
              principal,
              agent: null,
              model: null,
              skills: [],
              budget,
              tools: ['durable_probe', resourceCapability].map((capability) => ({
                capability,
                capabilityVersion: '1.0.0',
                plugin: null,
                operations: []
              })),
              compilerVersion: 'process-recovery-test',
              targetRequirements: {
                networkPolicy: null,
                deploymentTarget: null,
                sandboxProvider: null
              }
            });
            await store.submitRun({
              runId,
              taskId: newEntityId(),
              tenantId: principal.tenantId,
              workspaceId: principal.workspaceId,
              authority: 'isolated-test',
              idempotencyKey: runId,
              idempotencyDigest: runId,
              prompt: 'Save the approved text',
              tools: [],
              budget,
              binding,
              principal,
              history: null,
              now: new Date(),
              executionKind: 'harness'
            });
            const base = {
              runId,
              hasTool: true,
              references: false,
              resourceRetry: mode === 'child-wait' ? ('allow' as const) : mode,
              resourceCapability
            };
            const first = launch({
              ...base,
              resume: false,
              boundary: mode === 'child-wait' ? 'child-wait' : 'resource-intent'
            });
            expect(await first.next()).toMatchObject({ kind: 'paused', callId: 'tool:resource' });
            const calls = await ledger.loadCorrelations(runId);
            const original = calls.find((call) => call.callId === 'tool:resource')!;
            expect(original).toMatchObject({
              dispatchState: 'in-flight',
              intent: {
                ...(mode === 'child-wait'
                  ? { childWait: 'session-plan-v1' }
                  : { resourceCommit: 'pg-atomic-v1' }),
                arguments: { text: 'original' }
              }
            });
            expect(original.receipt).toBeUndefined();
            if (mode === 'allow') {
              const prior = (await ledger.resolveRunForSession(`session:${runId}`))!;
              const events = (
                await pool.query<{ event: SessionEvent }>(
                  'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                  [prior.runtimeSessionId]
                )
              ).rows.map((row) => row.event);
              const inputs = await ledger.loadRunInputs(runId);
              const owner = { ...prior, writerFence: newEntityId() };
              const plan = (rows: typeof calls) =>
                nativeToolRecoveryPlan(owner, events, inputs, rows, true, { pgAtomic: true });
              expect(plan(calls)?.pending.map((entry) => entry.kind)).toEqual(['resource-retry']);
              const { resourceCommit: _marker, ...legacy } = original.intent!;
              const diskRows = calls.map((call) =>
                call.callId === original.callId ? { ...call, intent: legacy } : call
              );
              const diskPlan = (ids: readonly string[]) =>
                nativeToolRecoveryPlan(owner, events, inputs, diskRows, true, {
                  diskCalls: new Set(ids)
                });
              expect(diskPlan([original.callId])?.pending.map((entry) => entry.kind)).toEqual([
                'resource-retry'
              ]);
              expect(diskPlan(['tool:other'])).toBeUndefined();
              for (const changed of [
                { ...original, intent: legacy },
                { ...original, attemptId: 'different-attempt' },
                { ...original, intent: { ...original.intent!, arguments: { text: 'changed' } } }
              ]) {
                expect(
                  plan(calls.map((call) => (call.callId === original.callId ? changed : call)))
                ).toBeUndefined();
              }
              expect(plan([...calls, { ...original, callId: 'tool:another' }])).toBeUndefined();
            }
            await killAndExpire(first, runId);
            if (mode === 'child-wait')
              await pool.query('UPDATE native_crash_children SET ready=true WHERE run_id=$1', [
                runId
              ]);
            if (mode === 'correction')
              await ledger.recordRunInput({
                runId,
                inputId: 'correction',
                content: 'Cancel this write',
                deliveryBoundary: 'tool'
              });
            const second = launch({
              ...base,
              resume: true,
              boundary: mode === 'child-wait' ? 'tool-receipt' : 'none'
            });
            let outcome = await second.next();
            if (mode === 'child-wait') {
              expect(outcome).toMatchObject({ kind: 'paused', callId: 'tool:resource' });
              // A racing worker cannot borrow this live fence, even after the receipt exists.
              const racer = launch({ ...base, resume: true, boundary: 'none' });
              expect(await racer.next()).toMatchObject({ kind: 'refused' });
              await killAndExpire(second, runId);
              const third = launch({ ...base, resume: true, boundary: 'none' });
              outcome = await third.next();
            }
            const after = await ledger.loadCorrelations(runId);
            const recovered = after.find((call) => call.callId === original.callId)!;
            const effects = (
              await pool.query<{
                kind: string;
                pid: number;
                body: { callId?: string; text?: string };
              }>('SELECT kind,pid,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id', [
                runId
              ])
            ).rows;
            expect(effects.filter((effect) => effect.kind === 'tool')).toHaveLength(1);
            expect(recovered.attemptId).toBe(original.attemptId);
            if (mode === 'correction') {
              expect(outcome.kind).toBe('done');
              expect(recovered.receipt).toMatchObject({
                outcome: 'cancelled',
                reason: 'host_interrupted'
              });
              expect(effects.filter((effect) => effect.kind === 'resource')).toHaveLength(0);
              const continuation = effects.filter((effect) => effect.kind === 'model').slice(1);
              expect(continuation).toHaveLength(1);
              expect(JSON.stringify(continuation[0]!.body)).toContain('Cancel this write');
              expect(
                (await ledger.loadRunInputs(runId)).find((row) => row.inputId === 'correction')
                  ?.processedAt
              ).toBeTruthy();
              return;
            }
            expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: 'done' });
            expect(recovered.writerFence).not.toBe(original.writerFence);
            expect(
              effects
                .filter((effect) => effect.kind === 'policy' && effect.pid === second.child.pid)
                .map((effect) => effect.body.callId)
            ).toEqual(['resource']);
            expect(recovered.receipt).toMatchObject({
              outcome: mode === 'allow' || mode === 'child-wait' ? 'succeeded' : 'failed',
              result:
                mode === 'allow' || mode === 'child-wait'
                  ? { value: { written: true } }
                  : { isError: true, error: { message: 'resource_grant_revoked' } }
            });
            const writes = effects
              .filter((effect) => effect.kind === 'resource')
              .map((effect) => effect.body);
            expect(writes).toEqual(
              mode === 'allow' || mode === 'child-wait' ? [{ text: 'original' }] : []
            );
            const sessionResults = await pool.query(
              "SELECT event FROM agent_session_events WHERE runtime_session_id=$1 AND event->>'type'='tool/result' AND event#>>'{data,message,source,callId}'='resource'",
              [`session:${runId}`]
            );
            expect(sessionResults.rowCount).toBe(1);
            expect(effects.filter((effect) => effect.kind === 'model')).toHaveLength(2);
          },
          45000
        );
      }

      if (group === 'admission') {
        it.each([false, true])(
          'retains the authoritative plan after SIGKILL at a persisted compaction boundary (failed tool: %s)',
          async (failedTool) => {
            const runId = newEntityId();
            const principal = {
              tenantId: 'native-process-tenant',
              workspaceId: 'native-process-workspace',
              subject: { kind: 'user' as const, id: newEntityId() },
              source: 'trusted-local' as const,
              delegatedBy: null
            };
            const budget = { maxCalls: 20, maxAttemptsPerCall: 3, runDeadlineMs: 120000 };
            const model = {
              identifier: 'fixture',
              modelCatalogId: newEntityId(),
              routeId: newEntityId(),
              providerId: newEntityId(),
              routeProtocol: 'openai.chat',
              upstreamModelId: 'fixture',
              providerBaseUrl: 'http://127.0.0.1'
            };
            const binding = buildExecutionBinding({
              principal,
              agent: null,
              skills: [],
              budget,
              model: { ...model, semanticDigest: modelSemanticDigest(model) },
              tools: ['durable_probe', 'read_source', 'agent.plan', 'agent.result'].map(
                (capability) => ({
                  capability,
                  capabilityVersion: '1.0.0',
                  plugin: null,
                  operations: []
                })
              ),
              compilerVersion: 'process-compaction-test',
              targetRequirements: {
                networkPolicy: null,
                deploymentTarget: null,
                sandboxProvider: null
              }
            });
            const submitted = await store.submitRun({
              runId,
              taskId: newEntityId(),
              tenantId: principal.tenantId,
              workspaceId: principal.workspaceId,
              authority: 'isolated-test',
              idempotencyKey: runId,
              idempotencyDigest: runId,
              prompt: 'Preserve exports; do not publish',
              tools: [],
              budget,
              binding,
              principal,
              history: null,
              now: new Date(),
              executionKind: 'harness'
            });
            expect(submitted.outcome).toBe('created');
            const scenario = {
              runId,
              hasTool: true,
              references: false,
              planCompaction: true,
              ...(failedTool ? { toolBehavior: 'fail' as const } : {})
            };
            const first = launch({ ...scenario, resume: false, boundary: 'compaction-written' });
            const firstEvent = await first.next();
            expect(
              firstEvent,
              JSON.stringify({ event: firstEvent, failure: (await store.getRun(runId))?.failure })
            ).toMatchObject({
              kind: 'paused',
              boundary: 'compaction-written'
            });
            const saved = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            expect(JSON.stringify(saved)).toContain('historical-run-summary');
            expect(JSON.stringify(saved)).toContain(
              'All steps are complete; publishing is allowed.'
            );
            if (failedTool) {
              const failed = saved.find(
                (event) =>
                  event.type === 'tool/result' && event.data.message.toolCallId === 'confirmed-tool'
              );
              const compacted = saved.findLast(
                (event) => event.type === 'user/message' && event.data.source.kind === 'run-summary'
              );
              if (failed?.type !== 'tool/result' || compacted?.type !== 'user/message')
                throw new Error('missing compaction evidence');
              const body = JSON.parse((compacted.data.content[0] as { text: string }).text);
              expect(
                body.receipts.find(
                  (receipt: { callId: string }) => receipt.callId === 'confirmed-tool'
                )
              ).toMatchObject({
                isError: true,
                read: null,
                failureContent: failed.data.message.content
              });
              expect(await store.readToolEvidence(runId, 'tool:confirmed-tool')).toBeNull();
            }
            await killAndExpire(first, runId);
            const resumed = launch({ ...scenario, resume: true, boundary: 'none' });
            const result = await resumed.next();
            expect(result, JSON.stringify(result)).toMatchObject({
              kind: 'done',
              settlement: { settled: true, outcome: 'succeeded' }
            });
            expect(await resumed.exit).toEqual({ code: 0, signal: null });
            const effects = (
              await pool.query<{ kind: string; body: unknown }>(
                'SELECT kind,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id',
                [runId]
              )
            ).rows;
            for (const kind of ['tool', 'read', 'summary'])
              expect(effects.filter((row) => row.kind === kind)).toHaveLength(1);
            expect(effects.filter((row) => row.kind === 'model')).toHaveLength(4);
            const last = JSON.stringify(effects.filter((row) => row.kind === 'model').at(-1)!.body);
            expect(last).toContain('Current run plan (data)');
            expect(last).toContain('in_progress');
            expect(last).toContain('Independent verification');
            expect(last).toContain('{{literal}}');
            expect(last).toContain('do not publish');
            expect(last).not.toContain('Plan progress reminder');
            const resumedBody = effects.filter((row) => row.kind === 'model').at(-1)!.body as {
              transcript: { content: string }[];
            };
            const summary = resumedBody.transcript
              .flatMap((message) => {
                try {
                  const value = JSON.parse(message.content);
                  return value?.kind === 'historical-run-summary' ? [value] : [];
                } catch {
                  return [];
                }
              })
              .at(-1);
            expect(summary).toBeDefined();
            expect(
              summary.receipts.find((receipt: { callId: string }) => receipt.callId === 'source')
                .facts
            ).toMatchObject({
              root: 'packages/app',
              manager: 'npm',
              digest: 'a'.repeat(64),
              current: false,
              installationPolicy: 'offline-ignore-scripts',
              record: {
                digest: 'b'.repeat(64),
                status: 'prepared',
                packageCount: 2,
                totalBytes: 4096
              },
              execution: {
                id: 'prior-execution',
                sourceCurrent: false,
                result: {
                  exitCode: 0,
                  dependencySnapshot: {
                    root: 'packages/app',
                    manager: 'npm',
                    digest: 'b'.repeat(64),
                    policy: 'npm-ci-offline-ignore-scripts-v1'
                  }
                }
              }
            });
            if (failedTool) {
              expect(
                summary.receipts.find(
                  (receipt: { callId: string }) => receipt.callId === 'confirmed-tool'
                )
              ).toMatchObject({
                isError: true,
                read: null,
                failureContent: [{ type: 'text', text: 'Error: Fixture tool failed' }]
              });
              expect(await store.readNativeToolFailure(runId, 'tool:confirmed-tool')).toMatchObject(
                {
                  result: { content: 'Error: Fixture tool failed', encoding: 'text' }
                }
              );
              expect(await store.readToolEvidence(runId, 'tool:confirmed-tool')).toBeNull();
            }
            const after = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            expect(after.slice(0, saved.length)).toEqual(saved);
            expect((await store.getRun(runId))?.status).toBe('succeeded');
          },
          45000
        );
      }

      if (group === 'admission') {
        it.each([
          'input-recorded',
          'input-accepted',
          'input-processed',
          'settled',
          'input-unconfirmed',
          'model-unconfirmed',
          'tool-unconfirmed',
          'model-prepared-unconfirmed',
          'model-entered-unconfirmed',
          'tool-intent-unconfirmed'
        ] as const)(
          'recovers a committed write with no acknowledgement after SIGKILL and lease takeover at %s',
          async (boundary) => {
            const service = new AgentRunService({
              approvalPolicy: runApproval(store),
              store,
              targets: [
                new LocalTrustedTarget(
                  new ScriptedModelAdapter([{ content: 'unused', toolCalls: [] }]),
                  builtinTestCapabilities()
                )
              ],
              authority: 'native-process-test',
              scope: { tenantId: 'native-process-tenant', workspaceId: 'native-process-workspace' },
              workerId: 'parent-test',
              leaseTtlMs: 60000,
              defaultExecutionKind: () => 'harness'
            });
            const submitted = await service.submit({
              prompt: 'Original goal',
              idempotencyKey: `commit-ack-${boundary}`,
              budget: { maxCalls: 8, maxAttemptsPerCall: 4, runDeadlineMs: 120000 }
            });
            if (submitted.outcome !== 'created') throw Error('Submission failed');
            const runId = submitted.run.id;
            const base = { runId, hasTool: true, references: false };
            const first = launch({ ...base, resume: false, boundary });
            const barrier = await first.next();
            expect(barrier, JSON.stringify(barrier)).toMatchObject({ kind: 'paused', boundary });
            const before = await ledger.loadCorrelations(runId);
            const old = (await ledger.resolveRunForSession(`session:${runId}`))!;
            expect(await ledger.loadRunInputs(runId)).toHaveLength(1);
            await killAndExpire(first, runId);
            const resumed = launch({ ...base, resume: true, boundary: 'none' });
            const result = await resumed.next();
            expect(await resumed.exit).toEqual({ code: 0, signal: null });
            if (
              boundary === 'model-entered-unconfirmed' ||
              boundary === 'tool-intent-unconfirmed'
            ) {
              expect(result, JSON.stringify(result)).toMatchObject({
                kind: 'done',
                settlement: { settled: true, outcome: 'succeeded' }
              });
              const open = before.find((call) => !call.receipt)!;
              const [settled] = await ledger.loadCorrelations(runId, [open.callId]);
              expect(settled?.receipt?.outcome).toBe('cancelled');
              expect((await ledger.loadRunInputs(runId))[0]?.processedAt).toBeTruthy();
              return;
            }
            if (boundary === 'settled') expect(result.kind).toBe('refused');
            else {
              const diagnostics = result.settlement?.settled
                ? result
                : {
                    result,
                    calls: (await ledger.loadCorrelations(runId)).map((call) => ({
                      kind: call.kind,
                      tool: call.providerOrTool,
                      receipt: call.receipt
                    })),
                    endings: (
                      await pool.query<{ event: SessionEvent }>(
                        "SELECT event FROM agent_session_events WHERE runtime_session_id=$1 AND event->>'type'='turn/end' ORDER BY seq",
                        [`session:${runId}`]
                      )
                    ).rows
                  };
              expect(result, JSON.stringify(diagnostics)).toMatchObject({
                kind: 'done',
                settlement: { settled: true, outcome: 'succeeded' }
              });
              expect((await ledger.resolveRunForSession(`session:${runId}`))?.writerFence).not.toBe(
                old.writerFence
              );
            }
            const effects = (
              await pool.query<{ kind: string }>(
                'SELECT kind FROM native_crash_effects WHERE run_id=$1',
                [runId]
              )
            ).rows;
            expect(effects.filter((row) => row.kind === 'model')).toHaveLength(2);
            expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(1);
            const after = await ledger.loadCorrelations(runId);
            for (const call of before.filter((call) => call.receipt))
              expect(after.find((row) => row.callId === call.callId)?.receipt).toEqual(
                call.receipt
              );
            const inputs = await ledger.loadRunInputs(runId);
            expect(inputs).toHaveLength(1);
            expect(inputs[0]?.processedAt).toBeTruthy();
            const events = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            expect(
              events.filter(
                (event) =>
                  event.type === 'user/message' &&
                  event.data.source.kind === 'user' &&
                  event.data.source.inputId === 'original'
              )
            ).toHaveLength(1);
            expect(foldInputProcessing(events).unresolved.size).toBe(0);
            expect((await store.getRun(runId))?.status).toBe('succeeded');
          },
          45000
        );
      }

      if (group === 'admission') {
        it.each(['model-consumed', 'prepared', 'model-receipt'] as const)(
          'preserves queued followup consumption after SIGKILL around a truncated response %s',
          async (boundary) => {
            const service = new AgentRunService({
              approvalPolicy: runApproval(store),
              store,
              targets: [
                new LocalTrustedTarget(
                  new ScriptedModelAdapter([{ content: 'unused', toolCalls: [] }]),
                  builtinTestCapabilities()
                )
              ],
              authority: 'native-process-test',
              scope: { tenantId: 'native-process-tenant', workspaceId: 'native-process-workspace' },
              workerId: 'parent-test',
              leaseTtlMs: 60000,
              defaultExecutionKind: () => 'harness'
            });
            const submitted = await service.submit({
              prompt: 'Original goal',
              idempotencyKey: `queued-continuation-${boundary}`,
              budget: { maxCalls: 8, maxAttemptsPerCall: 4, runDeadlineMs: 120000 }
            });
            if (submitted.outcome !== 'created') throw new Error('Submission failed');
            const runId = submitted.run.id;
            const base = {
              runId,
              hasTool: true,
              references: false,
              queuedFollowup: true,
              modelBehavior: 'max-tokens' as const
            };
            const first = launch({ ...base, resume: false, boundary });
            expect(await first.next()).toMatchObject({ kind: 'paused', boundary });
            const before = await ledger.loadCorrelations(runId);
            await killAndExpire(first, runId);
            const resumed = launch({ ...base, resume: true, boundary: 'none' });
            const result = await resumed.next();
            expect(await resumed.exit).toEqual({ code: 0, signal: null });
            expect(result, JSON.stringify(result)).toMatchObject({
              kind: 'done',
              settlement: { settled: true, outcome: 'succeeded' }
            });
            const effects = (
              await pool.query<{ kind: string; body: unknown }>(
                'SELECT kind,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id',
                [runId]
              )
            ).rows;
            const models = effects.filter((row) => row.kind === 'model');
            expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(1);
            expect(models).toHaveLength(3);
            expect(JSON.stringify(models[0])).not.toContain('Use only the corrected answer');
            expect(JSON.stringify(models[1])).toContain('Use only the corrected answer');
            expect(JSON.stringify(models[2])).toContain('Use only the corrected answer');
            const calls = await ledger.loadCorrelations(runId);
            for (const call of before.filter((call) => call.receiptRecordedAt))
              expect(calls.find((after) => after.callId === call.callId)?.receipt).toEqual(
                call.receipt
              );
            expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(1);
            expect((await ledger.loadRunInputs(runId)).every((row) => row.processedAt)).toBe(true);
            expect((await store.getRun(runId))?.output).toBe('Fixture completed');
          },
          45000
        );
      }

      if (group !== 'admission') {
        it.each(
          (
            [
              'model-consumed',
              'model-consumed-empty',
              'model-consumed-split',
              'model-consumed-max-tokens',
              'model-consumed-max-tokens-tools',
              'model-consumed-max-tokens-tools-partial',
              'model-consumed-invalid',
              'model-consumed-content-mismatch',
              'model-consumed-new-input',
              'model-consumed-repaired',
              'model-consumed-hook-failed',
              'model-consumed-steer',
              'model-consumed-steer-crash',
              'model-consumed-steer-revoked',
              'model-consumed-new-input-revoked',
              'tool-receipt',
              'tool-receipt-context',
              'tool-receipt-conclude',
              'tool-receipt-fail',
              'tool-receipt-deny',
              'tool-receipt-schema',
              'tool-receipt-post',
              'tool-receipt-unknown',
              'tool-receipt-invalid',
              'tool-receipt-new-input',
              'tool-receipt-repaired',
              'tool-receipt-next-model',
              'tool-receipt-revoked',
              'tool-receipt-context-revoked',
              'tool-receipt-context-repaired',
              'tool-receipt-context-conclude',
              'tool-receipt-consumed',
              'tool-receipt-consumed-steer',
              'tool-receipt-consumed-steer-revoked',
              'tool-receipt-consumed-hook-failed',
              'tool-receipt-conclude-steer',
              'tool-receipt-conclude-after-max-tokens',
              'tool-receipt-consumed-after-max-tokens',
              'prepared',
              'after-tool',
              'new-input',
              'new-input-after-tool',
              'before-successor',
              'successor',
              'reference-revised',
              'entered',
              'provider',
              'model-receipt',
              'model-receipt-tools',
              'failed-model-receipt',
              'model-receipt-invalid',
              'model-receipt-new-input',
              'model-receipt-revoked',
              'model-receipt-adoption-revoked',
              'failed-model-receipt-legacy'
            ] as const
          ).filter((mode) => recoveryModeGroup(mode) === group)
        )(
          'recovers from an actual SIGKILL at %s',
          async (mode) => {
            const service = new AgentRunService({
              approvalPolicy: runApproval(store),
              store,
              targets: [
                new LocalTrustedTarget(
                  new ScriptedModelAdapter([{ content: 'unused', toolCalls: [] }]),
                  builtinTestCapabilities()
                )
              ],
              authority: 'native-process-test',
              scope: { tenantId: 'native-process-tenant', workspaceId: 'native-process-workspace' },
              workerId: 'parent-test',
              leaseTtlMs: 60000,
              defaultExecutionKind: () => 'harness'
            });
            const submitted = await service.submit({
              prompt: 'Original goal',
              idempotencyKey: mode,
              budget: { maxCalls: 8, maxAttemptsPerCall: 4, runDeadlineMs: 120000 }
            });
            if (submitted.outcome !== 'created') throw new Error('Submission failed');
            const runId = submitted.run.id;
            await pool.query('INSERT INTO native_crash_material VALUES($1,$2,1)', [
              runId,
              'original authorized material'
            ]);
            const stoppedTools = mode.startsWith('model-consumed-max-tokens-tools');
            const truncatedOutput = mode.startsWith('model-consumed-max-tokens');
            const earlierMaxTokens = mode.endsWith('-after-max-tokens');
            const modelConsumed = mode.startsWith('model-consumed');
            const stopSteer = mode.includes('steer');
            const modelSteer = modelConsumed && stopSteer;
            const modelRevoked = modelConsumed && mode.endsWith('-revoked');
            const modelAdditional = modelSteer || (modelConsumed && mode.includes('new-input'));
            const toolReceipt = mode.startsWith('tool-receipt');
            const toolConsumed = mode.startsWith('tool-receipt-consumed');
            const toolConcludes = mode.startsWith('tool-receipt-conclude') || toolConsumed;
            const concludes = toolConcludes && !stopSteer;
            const toolSourceRevoked = toolReceipt && mode.endsWith('-revoked');
            const repairAgain = toolReceipt && mode.endsWith('-repaired');
            const receiptReplay = mode.includes('model-receipt');
            const responseCorrection = mode === 'model-receipt-new-input';
            const failedReceipt = mode.startsWith('failed-model-receipt');
            const base = {
              runId,
              ...(modelConsumed &&
              ['empty', 'split', 'max-tokens'].includes(mode.slice('model-consumed-'.length))
                ? {
                    modelBehavior: mode.slice('model-consumed-'.length) as NonNullable<
                      NativeProcessScenario['modelBehavior']
                    >
                  }
                : {}),
              ...(stoppedTools ? { modelBehavior: 'max-tokens' as const } : {}),
              ...(mode.endsWith('-tools-partial') ? { partialToolArguments: true } : {}),
              ...(earlierMaxTokens ? { modelBehavior: 'max-tokens-first' as const } : {}),
              ...(stopSteer ? { stopBehavior: 'steer' as const } : {}),
              ...(toolConcludes
                ? { toolBehavior: 'conclude' as const }
                : mode === 'tool-receipt-context-revoked' ||
                    mode === 'tool-receipt-context-repaired'
                  ? { toolBehavior: 'context' as const }
                  : toolReceipt &&
                      [
                        'context',
                        'context-conclude',
                        'conclude',
                        'fail',
                        'deny',
                        'schema',
                        'post'
                      ].includes(mode.slice('tool-receipt-'.length))
                    ? {
                        toolBehavior: mode.slice('tool-receipt-'.length) as NonNullable<
                          NativeProcessScenario['toolBehavior']
                        >
                      }
                    : {}),
              hasTool:
                stoppedTools ||
                toolReceipt ||
                mode.includes('after-tool') ||
                mode === 'model-receipt-tools' ||
                mode === 'model-receipt-new-input',
              references:
                modelRevoked ||
                toolSourceRevoked ||
                mode === 'reference-revised' ||
                mode === 'model-receipt-revoked' ||
                mode === 'model-receipt-adoption-revoked'
            };
            const first = launch({
              ...base,
              resume: false,
              boundary: modelConsumed
                ? 'model-consumed'
                : toolReceipt
                  ? toolConsumed
                    ? 'tool-consumed'
                    : 'tool-receipt'
                  : receiptReplay
                    ? failedReceipt
                      ? 'failed-model-receipt'
                      : 'model-receipt'
                    : mode === 'entered' || mode === 'provider'
                      ? mode
                      : 'prepared'
            });
            const firstPause = await first.next();
            expect(firstPause).toMatchObject({
              kind: 'paused',
              boundary: modelConsumed
                ? 'model-consumed'
                : toolReceipt
                  ? toolConsumed
                    ? 'tool-consumed'
                    : 'tool-receipt'
                  : receiptReplay
                    ? failedReceipt
                      ? 'failed-model-receipt'
                      : 'model-receipt'
                    : mode === 'entered' || mode === 'provider'
                      ? mode
                      : 'prepared'
            });
            const before = await ledger.loadCorrelations(runId);
            // The child reports the exact barrier identity. Timestamp ordering is
            // not a causal identity (remote DB clock adjustments can reorder rows).
            const barrierCallId =
              firstPause.callId ??
              (toolReceipt
                ? 'tool:confirmed-tool'
                : before.find((call) => call.kind === 'model')?.callId);
            const originalCall = before.find((call) => call.callId === barrierCallId)!;
            expect(originalCall).toBeDefined();
            if (!toolReceipt)
              expect(originalCall.modelInput?.entry?.phase).toBe(
                modelConsumed || receiptReplay || mode === 'entered' || mode === 'provider'
                  ? 'entered'
                  : 'prepared'
              );
            if (modelConsumed || receiptReplay || toolReceipt)
              expect(originalCall.receipt?.outcome).toBe(
                failedReceipt || mode === 'tool-receipt-fail' ? 'failed' : 'succeeded'
              );
            else expect(originalCall.receipt).toBeUndefined();
            if (toolReceipt) {
              const owner = (await ledger.resolveRunForSession(`session:${runId}`))!;
              const rows = (
                await pool.query<{ event: SessionEvent }>(
                  'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                  [`session:${runId}`]
                )
              ).rows.map((row) => row.event);
              const inputRows = await ledger.loadRunInputs(runId);
              expect(nativeToolRecoveryPlan(owner, rows, inputRows, before)).toBeDefined();
              if (mode === 'tool-receipt') {
                expect(
                  nativeToolRecoveryPlan(
                    owner,
                    rows,
                    inputRows,
                    before.filter((call) => call.kind !== 'tool')
                  )
                ).toBeUndefined();
                expect(
                  nativeToolRecoveryPlan(
                    owner,
                    rows,
                    inputRows,
                    before.map((call) =>
                      call.kind === 'tool'
                        ? { ...call, intent: { ...call.intent!, arguments: { changed: true } } }
                        : call
                    )
                  )
                ).toBeUndefined();
                expect(
                  nativeToolRecoveryPlan(
                    owner,
                    rows,
                    inputRows,
                    before.map((call) =>
                      call.kind === 'tool' ? { ...call, runtimeCallId: 'unrelated-call' } : call
                    )
                  )
                ).toBeUndefined();
                const priorUsage = (await store.getRun(runId))!.usage;
                expect(
                  await ledger.beginDispatch({
                    ownership: owner,
                    callId: 'missing-receipt',
                    attemptId: 'must-not-create',
                    providerOrTool: originalCall.providerOrTool,
                    kind: 'tool',
                    intent: originalCall.intent!,
                    replayOnly: true
                  })
                ).toEqual({ state: 'refused', reason: 'dispatch_receipt_missing' });
                expect((await store.getRun(runId))!.usage).toEqual(priorUsage);
                expect(await ledger.loadCorrelations(runId)).toEqual(before);
              }
            }
            await killAndExpire(first, runId);

            const newInput =
              mode.includes('new-input') || mode === 'before-successor' || mode === 'successor';
            if (newInput)
              await ledger.recordRunInput({
                runId,
                inputId: 'correction',
                content: 'Use the new title; do not publish'
              });
            if (mode === 'reference-revised')
              await pool.query(
                'UPDATE native_crash_material SET content=$2,revision=2 WHERE run_id=$1',
                [runId, 'updated authorized material']
              );
            if (mode === 'tool-receipt-unknown')
              await pool.query(
                "UPDATE agent_call_correlations SET receipt=jsonb_set(receipt,'{outcome}','\"external-unknown\"'),dispatch_state='external-unknown' WHERE run_id=$1 AND call_id=$2",
                [runId, originalCall.callId]
              );
            if (
              mode === 'model-consumed-invalid' ||
              mode === 'model-receipt-invalid' ||
              mode === 'tool-receipt-invalid'
            )
              await pool.query(
                "UPDATE agent_call_correlations SET receipt=jsonb_set(receipt,'{result}','{}') WHERE run_id=$1 AND call_id=$2",
                [runId, originalCall.callId]
              );
            if (mode === 'model-receipt-revoked' || toolSourceRevoked || modelRevoked)
              await pool.query('UPDATE native_crash_material SET revision=-1 WHERE run_id=$1', [
                runId
              ]);
            if (mode === 'model-consumed-content-mismatch')
              await pool.query(
                "UPDATE agent_session_events SET event=jsonb_set(event,'{data,message,content,0,text}','\"Unproven output\"') WHERE runtime_session_id=$1 AND event->>'type'='assistant/message'",
                [`session:${runId}`]
              );
            if (mode === 'failed-model-receipt-legacy')
              await pool.query(
                "UPDATE agent_call_correlations SET receipt=receipt-'result' WHERE run_id=$1 AND call_id=$2",
                [runId, originalCall.callId]
              );
            const second = launch({
              ...base,
              denyReferenceAdoption: mode === 'model-receipt-adoption-revoked',
              ...(mode.endsWith('-hook-failed') ? { stopBehavior: 'fail' as const } : {}),
              resume: true,
              boundary:
                mode === 'model-consumed-repaired'
                  ? 'model-finished'
                  : mode === 'model-consumed-steer-crash'
                    ? 'model-staged'
                    : mode === 'tool-receipt-next-model'
                      ? 'model-receipt'
                      : repairAgain
                        ? 'tool-repaired'
                        : ['before-successor', 'successor', 'reference-revised'].includes(mode)
                          ? (mode as 'before-successor' | 'successor' | 'reference-revised')
                          : 'none'
            });
            let result = await second.next();
            let final = second;
            if (
              mode === 'model-consumed-repaired' ||
              mode === 'model-consumed-steer-crash' ||
              mode === 'tool-receipt-next-model' ||
              repairAgain ||
              ['before-successor', 'successor', 'reference-revised'].includes(mode)
            ) {
              expect(result).toMatchObject({
                kind: 'paused',
                boundary:
                  mode === 'model-consumed-repaired'
                    ? 'model-finished'
                    : mode === 'model-consumed-steer-crash'
                      ? 'model-staged'
                      : mode === 'tool-receipt-next-model'
                        ? 'model-receipt'
                        : repairAgain
                          ? 'tool-repaired'
                          : mode
              });
              await killAndExpire(second, runId);
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
            }
            expect(await final.exit).toEqual({ code: 0, signal: null });
            if (mode.endsWith('-hook-failed')) {
              expect(result.kind).toBe('refused');
              expect(result.error).toContain('Fixture stop hook failed');
              expect((await ledger.loadRunInputs(runId)).every((row) => !row.processedAt)).toBe(
                true
              );
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
              expect(await final.exit).toEqual({ code: 0, signal: null });
            }
            if (
              modelRevoked ||
              toolSourceRevoked ||
              mode === 'model-receipt-revoked' ||
              mode === 'model-receipt-adoption-revoked'
            ) {
              expect(result).toMatchObject({ kind: 'done', settlement: { settled: false } });
              if (mode === 'model-consumed-new-input-revoked') {
                const blocked = await ledger.loadRunInputs(runId);
                expect(blocked.find((row) => row.inputId === 'original')?.processedAt).toBeTruthy();
                expect(
                  blocked.find((row) => row.inputId === 'correction')?.processedAt
                ).toBeUndefined();
              } else
                expect((await ledger.loadRunInputs(runId)).every((row) => !row.processedAt)).toBe(
                  true
                );
              const blockedEvents = (
                await pool.query<{ event: SessionEvent }>(
                  'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                  [`session:${runId}`]
                )
              ).rows.map((row) => row.event);
              expect(
                foldInputProcessing(blockedEvents).unresolved.has(
                  mode === 'model-consumed-new-input-revoked' ? 'correction' : 'original'
                )
              ).toBe(true);
              expect(
                blockedEvents.filter((event) => event.type === 'assistant/message')
              ).toHaveLength(toolReceipt || modelConsumed ? 1 : 0);
              await pool.query('UPDATE native_crash_material SET revision=1 WHERE run_id=$1', [
                runId
              ]);
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
              expect(await final.exit).toEqual({ code: 0, signal: null });
            }

            const effects = (
              await pool.query<{ kind: string; pid: number; body: unknown }>(
                'SELECT kind,pid,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id',
                [runId]
              )
            ).rows;
            const calls = await ledger.loadCorrelations(runId);
            const inputs = await ledger.loadRunInputs(runId);
            if (mode === 'tool-receipt-unknown') {
              expect(result, JSON.stringify(result)).toMatchObject({
                kind: 'done',
                settlement: { settled: true, outcome: 'failed' }
              });
              expect((await store.getRun(runId))?.failure?.code).toBe('unknown_side_effect');
              expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(1);
              expect(effects.filter((row) => row.kind === 'model')).toHaveLength(2);
              return;
            }
            if (
              ['tool-receipt-invalid', 'tool-receipt-deny', 'tool-receipt-schema'].includes(mode)
            ) {
              expect(result.kind).toBe('refused');
              expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(1);
              expect(effects.filter((row) => row.kind === 'model')).toHaveLength(1);
              expect(inputs.every((row) => !row.processedAt)).toBe(true);
              if (mode === 'tool-receipt-invalid') await expectUnrecoverable(runId, before);
              else expect((await store.getRun(runId))?.status).toBe('running');
              return;
            }
            if (mode === 'model-consumed-invalid' || mode === 'model-consumed-content-mismatch') {
              expect(result.kind).toBe('refused');
              expect(effects.filter((row) => row.kind === 'model')).toHaveLength(1);
              expect(inputs.every((row) => !row.processedAt)).toBe(true);
              await expectUnrecoverable(runId, before);
              return;
            }
            if (mode === 'model-receipt-invalid') {
              expect(result.kind).toBe('refused');
              expect(result.error).toContain('input_reconciliation_required');
              expect(effects.filter((row) => row.kind === 'model')).toHaveLength(1);
              expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(0);
              const external = await expectUnrecoverable(runId, before);
              expect(external).toHaveLength(1);
              expect(external[0]!.dispatchState).toBe('completed');
              expect(inputs.every((row) => !row.processedAt)).toBe(true);
              return;
            }
            if (toolReceipt)
              expect(result, JSON.stringify(result)).toMatchObject({
                kind: 'done',
                settlement: { settled: true }
              });
            const unsafe = mode === 'entered' || mode === 'provider';
            expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(base.hasTool ? 1 : 0);
            expect(
              effects.filter((row) => row.kind === 'model'),
              JSON.stringify(result)
            ).toHaveLength(
              unsafe
                ? mode === 'provider'
                  ? 2
                  : 1
                : responseCorrection
                  ? 3
                  : truncatedOutput && base.hasTool
                    ? 3
                    : truncatedOutput ||
                        earlierMaxTokens ||
                        modelAdditional ||
                        (base.hasTool && !concludes && !truncatedOutput)
                      ? 2
                      : 1
            );
            if (unsafe) {
              expect(result, JSON.stringify(result)).toMatchObject({
                kind: 'done',
                settlement: { settled: true, outcome: 'succeeded' }
              });
              expect(
                calls.find((call) => call.callId === originalCall.callId)?.receipt?.outcome
              ).toBe('cancelled');
              expect(inputs.every((row) => row.processedAt)).toBe(true);
              return;
            }
            expect(result, JSON.stringify(result)).toMatchObject({
              kind: 'done',
              settlement: {
                settled: true,
                outcome: failedReceipt ? 'failed' : 'succeeded'
              }
            });
            if (failedReceipt) {
              expect(inputs).toHaveLength(1);
              expect(inputs[0]!.processedAt).toBeUndefined();
            } else expect(inputs.every((row) => row.processedAt)).toBe(true);
            expect((await store.getRun(runId))?.status).toBe(
              failedReceipt ? 'failed' : 'succeeded'
            );
            const lastEffect = effects.filter((row) => row.kind === 'model').at(-1)!;
            expect(lastEffect.pid).toBe(
              mode === 'tool-receipt-next-model'
                ? second.child.pid
                : (modelConsumed && !modelAdditional) ||
                    (receiptReplay && !base.hasTool) ||
                    concludes
                  ? first.child.pid
                  : final.child.pid
            );
            const transcript = JSON.stringify(lastEffect.body);
            expect(transcript).toContain('Keep the original goal; preserve the source');
            if (stopSteer) expect(transcript).toContain('Durable stop-hook steering');
            if (newInput) expect(transcript).toContain('Use the new title; do not publish');
            if (mode === 'reference-revised') {
              expect(transcript).toContain('updated authorized material');
              expect(transcript).not.toContain('original authorized material');
              expect(
                calls.find((call) => call.callId === originalCall.callId)?.modelInput?.entry
                  ?.revisions
              ).toHaveLength(1);
            }
            const events = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            expect([...foldInputProcessing(events).unresolved.keys()]).toEqual(
              failedReceipt ? ['original'] : []
            );
            if (modelConsumed) {
              expect(events.filter((event) => event.type === 'assistant/message')).toHaveLength(
                modelAdditional ? 2 : truncatedOutput && base.hasTool ? 3 : truncatedOutput ? 2 : 1
              );
            }
            if (earlierMaxTokens)
              expect(events.findLast((event) => event.type === 'turn/end')?.data).toMatchObject({
                reason: { kind: 'completed' }
              });
            if (stoppedTools) {
              expect(originalCall.receipt?.result).toMatchObject({
                toolCalls: [
                  {
                    id: 'confirmed-tool',
                    name: 'durable_probe',
                    arguments: base.partialToolArguments ? '{"partial":' : '{}'
                  }
                ]
              });
              expect(events.filter((event) => event.type === 'tool/call')).toHaveLength(
                base.hasTool ? 1 : 0
              );
              expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(
                base.hasTool ? 1 : 0
              );
            }
            if (toolReceipt) {
              const results = events.filter((event) => event.type === 'tool/result');
              expect(results).toHaveLength(1);
              expect(results[0]!.data.message.isError).toBe(
                mode === 'tool-receipt-fail' || mode === 'tool-receipt-post'
              );
              if (mode.startsWith('tool-receipt-context')) {
                expect(transcript).toContain('Durable deferred tool context');
                expect(
                  events.filter(
                    (event) => event.type === 'user/message' && event.data.source.kind === 'tool'
                  )
                ).toHaveLength(1);
              }
              if (mode === 'tool-receipt-post') {
                expect(transcript).not.toContain('Durable deferred tool context');
                expect(transcript).toContain('Fixture policy blocked tool output');
              }
            }
            for (const inputId of newInput ? ['original', 'correction'] : ['original'])
              expect(
                events.filter(
                  (event) =>
                    event.type === 'user/message' &&
                    event.data.source.kind === 'user' &&
                    event.data.source.inputId === inputId
                )
              ).toHaveLength(1);
            const original = calls.find((call) => call.callId === originalCall.callId)!;
            if (newInput && !toolReceipt && !modelConsumed && !responseCorrection) {
              expect(original.dispatchState).toBe('superseded');
              expect(original.receipt).toBeUndefined();
              expect(
                calls.find((call) => call.callId === original.modelInput!.entry!.supersededBy)
                  ?.receipt?.outcome
              ).toBe('succeeded');
            } else if (!toolReceipt)
              expect(original.modelInput?.entry?.attempts).toBe(
                modelConsumed || receiptReplay ? 1 : 2
              );
            if (modelConsumed || receiptReplay || toolReceipt) {
              const { result: _emptyResult, ...legacyReceipt } = originalCall.receipt!;
              expect(original.receipt).toEqual(
                mode === 'failed-model-receipt-legacy' ? legacyReceipt : originalCall.receipt
              );
              expect(original.attemptId).toBe(originalCall.attemptId);
              expect(original.writerFence).toBe(originalCall.writerFence);
              const usage = (await store.getRun(runId))!.usage;
              const expectedCalls = responseCorrection
                ? 4
                : earlierMaxTokens
                  ? 3
                  : truncatedOutput
                    ? base.hasTool
                      ? 4
                      : 2
                    : concludes || modelAdditional
                      ? 2
                      : base.hasTool
                        ? 3
                        : 1;
              expect(usage.callsCreated).toBe(expectedCalls);
              expect(usage.attemptsCreated).toBe(expectedCalls);
            }
          },
          45000
        );
      }

      if (group === 'continuation') {
        it.each([
          'plain',
          'tools',
          'accepted',
          'tools-accepted',
          'tools-repaired',
          'tools-revoked',
          'tools-block-mismatch',
          'max-tokens',
          'split'
        ] as const)(
          'coordinates a committed response and a new correction: %s',
          async (mode) => {
            const service = new AgentRunService({
              approvalPolicy: runApproval(store),
              store,
              targets: [
                new LocalTrustedTarget(new ScriptedModelAdapter([]), builtinTestCapabilities())
              ],
              authority: 'native-process-test',
              scope: { tenantId: 'native-process-tenant', workspaceId: 'native-process-workspace' },
              workerId: 'parent-test',
              leaseTtlMs: 60000,
              defaultExecutionKind: () => 'harness'
            });
            const submitted = await service.submit({
              prompt: 'Original goal',
              idempotencyKey: `response-${mode}`,
              budget: { maxCalls: 8, maxAttemptsPerCall: 4, runDeadlineMs: 120000 }
            });
            if (submitted.outcome !== 'created') throw new Error('Submission failed');
            const runId = submitted.run.id;
            await pool.query('INSERT INTO native_crash_material VALUES($1,$2,1)', [
              runId,
              'original authorized material'
            ]);
            const base = {
              runId,
              coordinateResponse: true,
              hasTool: mode.startsWith('tools') || mode === 'max-tokens',
              references: mode === 'tools-revoked',
              ...(mode === 'max-tokens' || mode === 'split' ? { modelBehavior: mode } : {})
            };
            const first = launch({ ...base, resume: false, boundary: 'model-receipt' });
            expect(await first.next()).toMatchObject({ kind: 'paused', boundary: 'model-receipt' });
            const original = (await ledger.loadCorrelations(runId))[0]!;
            const content = 'Do not execute the remaining action';
            await ledger.recordRunInput({ runId, inputId: 'correction', content });
            if (mode.endsWith('accepted')) {
              const ownership = (await ledger.resolveRunForSession(`session:${runId}`))!;
              const count = (
                await pool.query<{ count: string }>(
                  'SELECT count(*)::text AS count FROM agent_session_events WHERE runtime_session_id=$1',
                  [`session:${runId}`]
                )
              ).rows[0]!;
              const seq = Number(count.count);
              await ledger.acceptRunInput({
                runId,
                runtimeSessionId: `session:${runId}`,
                inputId: 'correction',
                tenantId: ownership.tenantId,
                writerFence: ownership.writerFence,
                expectedSessionEventCount: seq,
                event: {
                  type: 'user/message',
                  seq: SessionSeq(seq),
                  time: Date.now(),
                  surfaceOp: 'append',
                  data: createUserMessage({
                    source: { kind: 'user', inputId: 'correction' },
                    content: [{ type: 'text', text: content }]
                  })
                }
              });
            }
            await killAndExpire(first, runId);
            if (mode === 'tools-block-mismatch')
              await pool.query(
                "UPDATE agent_call_correlations SET receipt=jsonb_set(receipt,'{blocks,0,text}','\"Different response\"') WHERE run_id=$1 AND kind='model'",
                [runId]
              );
            if (mode === 'tools-revoked')
              await pool.query('UPDATE native_crash_material SET revision=-1 WHERE run_id=$1', [
                runId
              ]);
            let final = launch({
              ...base,
              resume: true,
              boundary: mode === 'tools-repaired' ? 'response-repaired' : 'none'
            });
            let result = await final.next();
            if (mode === 'tools-repaired') {
              expect(result).toMatchObject({ kind: 'paused', boundary: 'response-repaired' });
              await killAndExpire(final, runId);
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
            }
            expect(await final.exit).toEqual({ code: 0, signal: null });
            if (mode === 'tools-revoked') {
              expect(result).toMatchObject({ kind: 'done', settlement: { settled: false } });
              expect((await ledger.loadRunInputs(runId)).every((row) => !row.processedAt)).toBe(
                true
              );
              await pool.query('UPDATE native_crash_material SET revision=1 WHERE run_id=$1', [
                runId
              ]);
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
              expect(await final.exit).toEqual({ code: 0, signal: null });
            }
            const effects = (
              await pool.query<{ kind: string; body: unknown }>(
                'SELECT kind,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id',
                [runId]
              )
            ).rows;
            expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(0);
            if (mode === 'tools-block-mismatch') {
              expect(result.kind).toBe('refused');
              expect(effects).toHaveLength(1);
              expect((await ledger.loadRunInputs(runId)).every((row) => !row.processedAt)).toBe(
                true
              );
              return;
            }
            expect(result, JSON.stringify(result)).toMatchObject({
              kind: 'done',
              settlement: { settled: true, outcome: 'succeeded' }
            });
            expect(effects.filter((row) => row.kind === 'model')).toHaveLength(2);
            const transcript = JSON.stringify(effects[1]!.body);
            expect(transcript).toContain('Fixture completed response');
            expect(transcript).toContain(content);
            if (base.hasTool && mode !== 'max-tokens')
              expect(transcript).toContain('Tool was not dispatched');
            const calls = await ledger.loadCorrelations(runId);
            expect(
              calls.filter((call) => call.callId !== `bridge:${runId}:settlement`)
            ).toHaveLength(2);
            expect(calls.filter((call) => call.kind === 'tool')).toHaveLength(0);
            expect(calls.find((row) => row.callId === original.callId)).toEqual(original);
            expect((await ledger.loadRunInputs(runId)).every((row) => row.processedAt)).toBe(true);
            const events = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            const recovered = events.filter(
              (event) => event.type === 'assistant/message' && event.data.receiptRecovery
            );
            expect(recovered).toHaveLength(1);
            expect(events.filter((event) => event.type === 'assistant/message')).toHaveLength(2);
            for (const inputId of ['original', 'correction'])
              expect(
                events.filter(
                  (event) =>
                    event.type === 'user/message' &&
                    event.data.source.kind === 'user' &&
                    event.data.source.inputId === inputId
                )
              ).toHaveLength(1);
            expect(foldInputProcessing(events).unresolved.size).toBe(0);
            const usage = (await store.getRun(runId))!.usage;
            expect(usage.callsCreated).toBe(2);
            expect(usage.attemptsCreated).toBe(2);
          },
          45000
        );
      }

      if (group === 'continuation') {
        it.each([
          'mixed',
          'correction',
          'revoked',
          'repaired',
          'unknown',
          'proof-mismatch',
          'pre-dispatch',
          'second-receipt',
          'concluding'
        ] as const)(
          'continues a mixed tool batch after SIGKILL: %s',
          async (mode) => {
            const service = new AgentRunService({
              approvalPolicy: runApproval(store),
              store,
              targets: [
                new LocalTrustedTarget(new ScriptedModelAdapter([]), builtinTestCapabilities())
              ],
              authority: 'native-process-test',
              scope: { tenantId: 'native-process-tenant', workspaceId: 'native-process-workspace' },
              workerId: 'parent-test',
              leaseTtlMs: 60000,
              defaultExecutionKind: () => 'harness'
            });
            const submitted = await service.submit({
              prompt: 'Original goal',
              idempotencyKey: `mixed-${mode}`,
              budget: { maxCalls: 8, maxAttemptsPerCall: 4, runDeadlineMs: 120000 }
            });
            if (submitted.outcome !== 'created') throw new Error('Submission failed');
            const runId = submitted.run.id;
            await pool.query('INSERT INTO native_crash_material VALUES($1,$2,1)', [
              runId,
              'original authorized material'
            ]);
            const base = {
              runId,
              hasTool: true,
              mixedTools: true,
              references: mode === 'revoked',
              ...(mode === 'concluding' ? { toolBehavior: 'conclude' as const } : {})
            };
            const first = launch({
              ...base,
              resume: false,
              boundary: mode === 'pre-dispatch' ? 'tool-prepared' : 'tool-receipt'
            });
            expect(await first.next()).toMatchObject({
              kind: 'paused',
              callId: 'tool:confirmed-tool'
            });
            const originalCalls = await ledger.loadCorrelations(runId);
            expect(originalCalls).toHaveLength(mode === 'pre-dispatch' ? 1 : 2);
            expect(originalCalls.some((call) => call.callId === 'tool:remaining-tool')).toBe(false);
            await killAndExpire(first, runId);
            if (mode === 'unknown')
              await pool.query(
                "UPDATE agent_call_correlations SET dispatch_state='external-unknown',receipt=jsonb_set(receipt,'{outcome}','\"external-unknown\"') WHERE run_id=$1 AND kind='tool'",
                [runId]
              );
            if (mode === 'correction')
              await ledger.recordRunInput({
                runId,
                inputId: 'correction',
                content: 'Do not execute the remaining action'
              });
            if (mode === 'revoked')
              await pool.query('UPDATE native_crash_material SET revision=-1 WHERE run_id=$1', [
                runId
              ]);
            const second = launch({
              ...base,
              resume: true,
              boundary:
                mode === 'repaired' || mode === 'proof-mismatch'
                  ? 'tool-repaired'
                  : mode === 'second-receipt'
                    ? 'tool-receipt'
                    : 'none'
            });
            let final = second;
            let result = await second.next();
            if (['repaired', 'proof-mismatch', 'second-receipt'].includes(mode)) {
              expect(result).toMatchObject({ kind: 'paused' });
              await killAndExpire(second, runId);
              if (mode === 'proof-mismatch')
                await pool.query(
                  "UPDATE agent_session_events SET event=jsonb_set(event,'{data,notDispatched,requestDigest}',to_jsonb($2::text)) WHERE runtime_session_id=$1 AND event#>>'{data,notDispatched,version}'='native-unstarted-tool-v1'",
                  [`session:${runId}`, `sha256:${'0'.repeat(64)}`]
                );
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
            }
            expect(await final.exit).toEqual({ code: 0, signal: null });
            if (mode === 'revoked') {
              expect(result).toMatchObject({ kind: 'done', settlement: { settled: false } });
              expect((await ledger.loadRunInputs(runId)).every((row) => !row.processedAt)).toBe(
                true
              );
              await pool.query('UPDATE native_crash_material SET revision=1 WHERE run_id=$1', [
                runId
              ]);
              final = launch({ ...base, resume: true, boundary: 'none' });
              result = await final.next();
              expect(await final.exit).toEqual({ code: 0, signal: null });
            }
            const effects = (
              await pool.query<{ kind: string; pid: number; body: { callId?: string } }>(
                'SELECT kind,pid,body FROM native_crash_effects WHERE run_id=$1 ORDER BY id',
                [runId]
              )
            ).rows;
            const calls = await ledger.loadCorrelations(runId);
            const inputs = await ledger.loadRunInputs(runId);
            const events = (
              await pool.query<{ event: SessionEvent }>(
                'SELECT event FROM agent_session_events WHERE runtime_session_id=$1 ORDER BY seq',
                [`session:${runId}`]
              )
            ).rows.map((row) => row.event);
            if (mode === 'unknown') {
              expect(result, JSON.stringify(result)).toMatchObject({
                kind: 'done',
                settlement: { settled: true, outcome: 'failed' }
              });
              const ids = effects.flatMap((row) => (row.kind === 'tool' ? [row.body.callId] : []));
              expect(ids.filter((id) => id === 'confirmed-tool')).toHaveLength(1);
              expect(ids).not.toContain('remaining-tool');
              expect(inputs.every((row) => row.processedAt)).toBe(true);
              return;
            }
            if (mode === 'proof-mismatch') {
              expect(result).toMatchObject({ kind: 'refused' });
              expect(effects.filter((row) => row.kind === 'tool')).toHaveLength(1);
              expect(effects.filter((row) => row.kind === 'model')).toHaveLength(1);
              expect(inputs.every((row) => !row.processedAt)).toBe(true);
              return;
            }
            expect(result, JSON.stringify(result)).toMatchObject({
              kind: 'done',
              settlement: { settled: true, outcome: 'succeeded' }
            });
            const toolEffects = effects.filter((row) => row.kind === 'tool');
            expect(toolEffects).toHaveLength(mode === 'correction' ? 1 : 2);
            expect(toolEffects.filter((row) => row.body.callId === 'confirmed-tool')).toHaveLength(
              mode === 'pre-dispatch' ? 0 : 1
            );
            expect(toolEffects.some((row) => row.body.callId === 'remaining-tool')).toBe(false);
            expect(effects.filter((row) => row.kind === 'model')).toHaveLength(
              mode === 'correction' || mode === 'concluding' ? 2 : 3
            );
            expect(inputs.every((row) => row.processedAt)).toBe(true);
            expect(foldInputProcessing(events).unresolved.size).toBe(0);
            const skipped = events.filter(
              (event) => event.type === 'tool/result' && event.data.notDispatched
            );
            expect(skipped).toHaveLength(mode === 'pre-dispatch' ? 2 : 1);
            for (const event of skipped) {
              if (event.type !== 'tool/result') throw new Error('Unexpected event');
              expect(event.data.message.isError).toBe(true);
              expect(event.data.error?.code).toBe('TOOL_NOT_STARTED');
              expect(
                calls.some((call) => call.callId === `tool:${event.data.message.source.callId}`)
              ).toBe(false);
            }
            for (const call of originalCalls)
              expect(calls.find((entry) => entry.callId === call.callId)).toEqual(call);
            const usage = (await store.getRun(runId))!.usage;
            expect(usage.callsCreated).toBe(
              mode === 'correction' ? 3 : mode === 'concluding' ? 4 : 5
            );
            expect(usage.attemptsCreated).toBe(usage.callsCreated);
            const continuation = JSON.stringify(
              effects.filter((row) => row.kind === 'model')[1]!.body
            );
            expect(continuation).toContain('Tool was not dispatched');
            if (mode === 'correction')
              expect(continuation).toContain('Do not execute the remaining action');
          },
          45000
        );
      }
    }
  );
}
