// Deliberately stopped by the parent on either side of the real PG commit.
import { text } from 'node:stream/consumers';
import pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { SystemPrompt, joinContextSections } from '@keeco/harness/runtime/context';
import { ToolRuntime } from '@keeco/harness/runtime/tools';
import { Context } from '@keeco/cordis';
import { configSchema } from '@keeco/config';
import { createPool, pgExecutor, postgresEngine } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { composeExecutionWorker } from '@keeco/execution-plane';
import { PgRunLedgerPort, SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { officeRegistration } from '@keeco/plugins/composition/bindings/office.registration';

const {
  config: options,
  capabilities,
  call,
  request,
  point,
  takeover,
  expiringLeaseMs
} = JSON.parse(await text(process.stdin));
if (!/^management_credentials_[a-f0-9]+$/.test(options.database?.schema))
  throw Error('Isolated test schema required');
const config = configSchema.parse(options);
const pause = async (value) => {
  process.send({ point, value });
  await new Promise(() => {});
};
if (point === 'before-commit') {
  // Stop the resource owner after both the mutation and its receipt reached
  // PostgreSQL, exactly when that connection would send COMMIT.
  const query = pg.Client.prototype.query;
  const receipts = new WeakSet();
  pg.Client.prototype.query = function (statement, ...args) {
    const sql = typeof statement === 'string' ? statement : statement.text;
    if (request && /^\s*INSERT INTO file_command_receipts\b/i.test(sql)) receipts.add(this);
    if (call && /^\s*UPDATE agent_call_correlations\s+SET receipt\s*=/i.test(sql))
      receipts.add(this);
    if (sql === 'ROLLBACK') receipts.delete(this);
    if (sql === 'COMMIT' && receipts.delete(this)) {
      if (request) return pause({});
      const { runId, callId, attemptId } = call.native;
      return query
        .call(
          this,
          'SELECT receipt FROM agent_call_correlations WHERE run_id=$1 AND call_id=$2 AND attempt_id=$3',
          [runId, callId, attemptId]
        )
        .then(({ rows }) => {
          const receipt = rows[0]?.receipt;
          if (!receipt) throw Error('Missing uncommitted resource receipt');
          const { value } = receipt.result;
          return pause(expiringLeaseMs ? { pid: process.pid, result: value } : value);
        });
    }
    return query.call(this, statement, ...args);
  };
}
if (request) {
  const { buildApp } = await import('../../apps/api/dist/app.js');
  const host = await buildApp(config);
  const reply = await host.app.inject(request);
  if (reply.statusCode !== 200) throw new Error('File command failed: ' + reply.body);
  await pause(reply.json());
}
const pool = createPool(config.database, () => {}, config.runtime.authority);
const root = new Context();
let target;
const worker = await composeExecutionWorker({
  context: root,
  config,
  pool,
  capabilityCatalog: () => capabilities,
  mountOffice: async (options) => {
    const scope = root.isolate('office');
    const fiber = scope.plugin(officeRegistration(options).plugin);
    await fiber;
    return { host: scope.office, release: () => fiber.dispose() };
  },
  mountCapability: async (scope, registration) => {
    const fiber = scope.plugin(registration.plugin, registration.config);
    await fiber;
    if (registration.name === '@keeco/execution-plane/native-tools')
      target = scope.nativeAgentTools.target;
    return fiber;
  }
});
try {
  const ledger = new PgRunLedgerPort(pool, { canCommitResource });
  const store = new PgRunStore(pool);
  const runId = call.native.runId;
  const previous = await ledger.resolveRunForSession(call.native.runtimeSessionId);
  let native = call.native;
  let [record] = await ledger.loadCorrelations(runId, [native.callId]);
  if (takeover) {
    if (previous.writerFence !== native.writerFence || record.writerFence !== native.writerFence)
      throw Error('Crash fixture does not own the persisted intent');
    const { usage } = await store.getRun(runId);
    const claim = await ledger.claimQueuedRun(previous, { leaseMs: 300000 });
    if (!claim.claimed || claim.fence === native.writerFence)
      throw Error('Expected an expired lease and a new fence');
    const ownership = await ledger.resolveRunForSession(native.runtimeSessionId);
    const begin = {
      ownership,
      kind: 'tool',
      providerOrTool: call.capability,
      callId: native.callId,
      attemptId: native.attemptId,
      intent: record.intent
    };
    const replay = await ledger.beginDispatch({ ...begin, replayOnly: true });
    if (replay.state === 'new' || replay.state === 'completed')
      throw Error('Incomplete receipt was executable in replayOnly mode');
    const ordinary = await ledger.beginDispatch(begin);
    if (ordinary.state !== 'refused' || ordinary.reason !== 'dispatch_resource_recovery_required')
      throw Error('Ordinary dispatch bypassed the recovery plan');
    const recovery = { ...begin, reviewedResourceInputIds: [] };
    const changed = await ledger.beginDispatch({
      ...recovery,
      intent: { ...record.intent, arguments: { ...record.intent.arguments, content: 'different' } }
    });
    if (changed.state !== 'refused') throw Error('Changed payload was accepted');
    const retry = await ledger.beginDispatch(recovery);
    if (retry.state !== 'new') throw Error('Uncommitted resource takeover: ' + retry.state);
    [record] = await ledger.loadCorrelations(runId, [native.callId]);
    native = { ...native, writerFence: claim.fence, generation: claim.executionSeal.generation };
    if (!isDeepStrictEqual((await store.getRun(runId)).usage, usage))
      throw Error('Recovery charged the original call twice');
    if (record.writerFence !== native.writerFence || record.attemptId !== native.attemptId)
      throw Error('Recovered correlation lost its original attempt');
  }
  const run = await store.getRun(runId);
  const execution = new Context();
  const approvals = new SqlRunToolApprovalPort(postgresEngine(pool));
  if (takeover) {
    const argumentsJson = JSON.stringify(call.args);
    const approval = await approvals.recordPendingApproval({
      runId,
      runtimeSessionId: native.runtimeSessionId,
      callId: call.callId,
      toolName: call.capability,
      argumentsJson,
      argumentsDigest: createHash('sha256').update(argumentsJson).digest('hex'),
      reason: 'Isolated resource recovery',
      writerFence: native.writerFence,
      expiresAt: new Date(Date.now() + 300000)
    });
    if (approval.outcome !== 'replay' || approval.record.status !== 'approved')
      throw Error('Original approval did not replay');
  }
  execution.provide('approval', {
    async check(exec) {
      const records = await approvals.listApprovals(run.id);
      const approved = records.some(
        (row) =>
          row.status === 'approved' &&
          row.callId === exec.callId &&
          row.toolName === exec.name &&
          row.decidedBy === run.input.principal.subject.id &&
          row.writerFence === call.native.writerFence &&
          row.runtimeSessionId === call.native.runtimeSessionId &&
          isDeepStrictEqual(JSON.parse(row.argumentsJson), exec.arguments)
      );
      return approved ? { kind: 'allow' } : { kind: 'deny', reason: 'original_approval_required' };
    }
  });
  await execution.plugin(SystemPrompt);
  await execution.plugin(ToolRuntime);
  target.registerCapabilities({
    runFor: async () => run,
    dispatchOf: () => native,
    register: (definitions) => {
      const handles = definitions
        .filter((def) => def.name === call.capability)
        .map((def) => execution.tools.register(def));
      return () => handles.forEach((release) => release());
    }
  });
  if (expiringLeaseMs && !(await ledger.renewWriter(call.native, expiringLeaseMs)))
    throw Error('Cannot start bounded crash-test lease');
  const sections = call.snapshot?.sections;
  const messages = sections && [
    {
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections },
      content: [{ type: 'text', text: joinContextSections(sections) }]
    },
    {
      role: 'assistant',
      content: [{ type: 'tool-call', id: call.callId, name: call.capability, arguments: call.args }]
    }
  ];
  const receipt = await ledger.commitResourceResult(record, async () => {
    await pgExecutor(pool).query("SET LOCAL lock_timeout = '2s'");
    const result = await execution.tools.execute({
      ...(messages
        ? { agent: { id: native.runtimeSessionId, session: { deriveMessages: () => messages } } }
        : {}),
      name: call.capability,
      callId: call.callId,
      arguments: call.args,
      signal: new AbortController().signal
    });
    if (result.isError) {
      if (!takeover) throw new Error(result.error.message);
      return { outcome: 'failed', toolResultVersion: 'native-tool-result-v1', result };
    }
    return { outcome: 'succeeded', toolResultVersion: 'native-tool-result-v1', result };
  });
  if (takeover) {
    const ownership = await ledger.resolveRunForSession(native.runtimeSessionId);
    const begin = {
      ownership,
      kind: 'tool',
      providerOrTool: call.capability,
      callId: native.callId,
      attemptId: native.attemptId,
      intent: record.intent
    };
    for (const replayOnly of [false, true]) {
      const replay = await ledger.beginDispatch({ ...begin, replayOnly });
      if (replay.state !== 'completed' || !isDeepStrictEqual(replay.receipt, receipt))
        throw Error('Failed to replay the recovered resource receipt');
    }
    await pause({
      pid: process.pid,
      receipt,
      generation: native.generation,
      fence: native.writerFence
    });
  }
  if (point === 'after-commit') await pause(receipt.result.value);
} finally {
  await worker.close();
  await pool.end();
}
