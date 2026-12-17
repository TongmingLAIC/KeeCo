// Explicit, reversible instrumentation of the isolated acceptance host only.
// No prompts, results, credentials or personal database writes are observed.
import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { ExecutionCapacity, ExecutionBindingAuthority } from '@keeco/agent-runtime';
import { SessionDelegation, SessionService } from '@keeco/session';
import { RunExecutionSlot } from '../../packages/execution-plane/dist/harness/run-execution-slot.js';
import { summarizeMeasurements } from './harness-efficiency-meter.mjs';

export function profileSessionExecution(host) {
  const events = [],
    undo = [],
    scope = new AsyncLocalStorage(),
    patchedStores = new WeakSet();
  const reads = {};
  let nextSpan = 0;
  let dropped = 0;
  const mark = (phase, fields = {}) => {
    if (events.length >= 20000) {
      dropped++;
      return;
    }
    events.push({ phase, at: performance.now(), ...fields });
  };
  const wrap = (owner, name, around) => {
    const original = owner[name];
    if (typeof original !== 'function') throw new Error('Missing profiling boundary: ' + name);
    const hadOwn = Object.hasOwn(owner, name);
    owner[name] = function (...args) {
      return around.call(this, original, args);
    };
    undo.push(() => {
      if (hadOwn) owner[name] = original;
      else delete owner[name];
    });
  };
  const span = (owner, name, phase, fields, accept = () => true) =>
    wrap(owner, name, async function (original, args) {
      const data = { spanId: ++nextSpan, ...fields(args) };
      mark(phase + '.start', data);
      try {
        const result = await original.apply(this, args);
        mark(phase + '.end', { ...data, accepted: accept(result) });
        return result;
      } catch (error) {
        mark(phase + '.error', data);
        throw error;
      }
    });
  // Acceptance diagnostics: correlate nested authorization work without logging its inputs.
  const authorityScope = new AsyncLocalStorage();
  for (const name of [
    'resolveForSubmission',
    'revalidateForDispatch',
    'verifyBindingFacts',
    'bindApplicationSources',
    'modelFact',
    'modelDriftRefusal',
    'sessionToolFacts',
    'automaticSessionToolFacts',
    'pluginsRefusal',
    'availableAutomaticTools'
  ]) {
    wrap(ExecutionBindingAuthority.prototype, name, async function (original, args) {
      const input = args[0];
      const fields = {
        ...authorityScope.getStore(),
        spanId: ++nextSpan,
        ...(input?.submission?.sessionContext?.sessionId
          ? { sessionId: input.submission.sessionContext.sessionId }
          : {}),
        ...(input?.run?.id ? { runId: input.run.id } : {})
      };
      return authorityScope.run(fields, async () => {
        mark('authority.' + name + '.start', fields);
        try {
          return await original.apply(this, args);
        } finally {
          mark('authority.' + name + '.end', fields);
        }
      });
    });
  }
  wrap(SessionService.prototype, 'submitAuthorized', function (original, args) {
    if (!patchedStores.has(this.execution)) {
      patchedStores.add(this.execution);
      for (const name of ['preflight', 'submitRun'])
        span(this.execution, name, 'session.' + name, ([input]) => ({
          sessionId: input.sessionId
        }));
    }
    return original.apply(this, args);
  });
  wrap(host.runs.store, 'getRun', async function (original, args) {
    const at = performance.now();
    const result = await original.apply(this, args);
    const entry = (reads[args[0]] ??= { calls: 0, totalMs: 0 });
    entry.calls++;
    entry.totalMs += performance.now() - at;
    return result;
  });
  // These are the real host-injected ports, including the local write-recovery subclass.
  const orchestrator = host.bridge.orchestrator,
    ledger = orchestrator.options.ledger;
  span(host.runs.store, 'submitRun', 'run.create', ([input]) => ({
    runId: input.runId,
    sessionId: input.sessionAdmission?.sessionId,
    role: input.sessionAdmission?.role
  }));
  wrap(host.runs.store, 'commitDriver', async function (original, args) {
    const result = await original.apply(this, args);
    if (
      result.outcome === 'committed' &&
      ['succeeded', 'failed', 'canceled'].includes(args[0].patch.status)
    )
      mark('graph.terminal', { runId: args[0].runId, status: args[0].patch.status });
    return result;
  });
  wrap(orchestrator, 'selectOrCreate', function (original, args) {
    const runId = args[0].ownership.runId;
    mark('run.route', { runId });
    return scope.run({ runId }, () => original.apply(this, args));
  });
  wrap(ExecutionCapacity.prototype, 'tryAcquire', function (original, args) {
    const result = original.apply(this, args),
      current = scope.getStore();
    if (current) mark(result ? 'slot.acquired' : 'slot.blocked', current);
    return result;
  });
  span(
    ledger,
    'claimQueuedRun',
    'run.claim',
    ([ownership]) => ({ runId: ownership.runId }),
    (r) => r.claimed
  );
  span(ledger, 'acceptRunInput', 'input.accept', ([input]) => ({ runId: input.runId }));
  span(
    ledger,
    'beginDispatch',
    'dispatch.begin',
    ([input]) => ({ runId: input.ownership.runId, callId: input.callId, kind: input.kind }),
    (r) => r.state === 'new' || r.state === 'completed'
  );
  span(ledger, 'enterModelDispatch', 'model.enter', ([input]) => ({
    runId: input.ownership.runId,
    callId: input.callId
  }));
  span(ledger, 'recordReceipt', 'receipt', ([record]) => ({
    runId: record.runId,
    callId: record.callId,
    kind: record.kind
  }));
  span(ledger, 'settleBridgedRun', 'run.settle', ([runId]) => ({ runId }));
  if (orchestrator.options.committedModel)
    span(orchestrator.options, 'committedModel', 'model.project', ([runId, callId]) => ({
      runId,
      callId
    }));
  wrap(RunExecutionSlot.prototype, 'wait', async function (original, [work, signal]) {
    const runId = [...orchestrator.slots].find(([, slot]) => slot === this)?.[0];
    mark('child.wait', { runId });
    try {
      const value = await original.call(
        this,
        async () => {
          try {
            return await work();
          } finally {
            mark('child.ready', { runId });
          }
        },
        signal
      );
      mark('child.resumed', { runId });
      return value;
    } catch (error) {
      mark('child.resume.error', { runId });
      throw error;
    }
  });
  wrap(SessionDelegation.prototype, 'settleChild', async function (original, args) {
    if (!patchedStores.has(this.delegations)) {
      patchedStores.add(this.delegations);
      span(
        this.delegations,
        'settleDelegation',
        'child.settlement',
        ([, sessionId, delegationId]) => ({ sessionId, delegationId }),
        Boolean
      );
    }
    return original.apply(this, args);
  });
  return {
    mark,
    events,
    reads,
    get dropped() {
      return dropped;
    },
    close() {
      for (const restore of undo.reverse()) restore();
    }
  };
}

export function summarizeSamples(samples) {
  return summarizeMeasurements(samples.map((sample) => sample.phases ?? {}));
}

export function measureSample(sample, events, requests) {
  const mine = events.filter((e) => e.runId === sample.runId);
  const first = (phase, extra = () => true) => mine.find((e) => e.phase === phase && extra(e))?.at;
  const between = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.round(b - a) : null);
  const call = requests.find((c) => c.sampleTag === sample.sampleTag);
  if (!call || sample.modelCalls !== 1) return;
  const modelBegin = first('dispatch.begin.start', (e) => e.kind === 'model');
  const receiptStart = first(
    'receipt.start',
    (e) => e.kind === 'model' && !e.callId.startsWith('bridge:')
  );
  const receiptEnd = first(
    'receipt.end',
    (e) => e.kind === 'model' && !e.callId.startsWith('bridge:')
  );
  const created = first('run.create.end');
  const acquired = first('slot.acquired');
  sample.phases = {
    inputPreparation: between(sample.startedAt, first('run.create.start')),
    runAdmission: between(first('run.create.start'), created),
    admissionToSlot: between(created, acquired),
    capacityQueue:
      first('slot.blocked') === undefined ? 0 : between(first('slot.blocked'), acquired),
    loopPreparation: between(acquired, modelBegin),
    dispatchPreparation: between(modelBegin, call.startedAt),
    providerFirstText: between(call.startedAt, call.firstTextAt),
    providerTailAndDecode: between(call.firstTextAt, receiptStart),
    receiptCommit: between(receiptStart, receiptEnd),
    receiptToVisible: between(receiptEnd, sample.visibleAt),
    providerAndDecode: between(call.startedAt, receiptStart),
    localBeforeProvider: between(sample.startedAt, call.startedAt),
    localAfterProvider: between(receiptStart, sample.visibleAt),
    visible: between(sample.startedAt, sample.visibleAt)
  };
  sample.phases.localTotal = sample.phases.localBeforeProvider + sample.phases.localAfterProvider;
  sample.timingComplete = Object.values(sample.phases).every((v) => v !== null && v >= -2);
  sample.capacityRefusals = mine.filter((e) => e.phase === 'slot.blocked').length;
}

export function measureChild(sample, events) {
  const parent = events.filter((e) => e.runId === sample.runId);
  const first = (list, phase) => list.find((e) => e.phase === phase)?.at;
  const terminal = first(
    events.filter((e) => e.runId === sample.child?.runId),
    'graph.terminal'
  );
  const settlement = events.find(
    (e) =>
      e.phase === 'child.settlement.end' &&
      e.sessionId === sample.sessionId &&
      (!sample.child?.delegationId || e.delegationId === sample.child.delegationId) &&
      e.accepted
  )?.at;
  const ready = first(parent, 'child.ready'),
    resumed = first(parent, 'child.resumed');
  const receipt = parent.find(
    (e) => e.phase === 'receipt.end' && e.callId === sample.child?.callId
  )?.at;
  const begin = parent.find(
    (e) => e.phase === 'receipt.start' && e.callId === sample.child?.callId
  )?.at;
  const diff = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.round(b - a) : null);
  return {
    childTerminalToSettlement: diff(terminal, settlement),
    settlementToResultReady: diff(settlement, ready),
    resumeCapacityQueue: diff(ready, resumed),
    resultReadyToReceipt: diff(resumed, receipt),
    toolReceiptCommit: diff(begin, receipt),
    childTerminalToParentReceipt: diff(terminal, receipt)
  };
}
