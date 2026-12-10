import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { runSubmitSchema } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
// E01 round-9: this suite pins the HISTORY PROJECTION semantics that land in
// round-9 (policy v2 — the final no-tool-round reply enters the projection),
// so it imports the runtime SOURCE tree directly; the package dist is built
// serially by root and would otherwise still carry the round-8 semantics.
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  PgRunStore,
  builtinTestCapabilities,
  createRunHistoryReader,
  initialDriverState,
  isDriverState,
  referenceOfRun,
  type DriverTranscriptEntry,
  type ExecutionPrincipal,
  type ModelClient,
  type ModelGenerateRequest,
  type ModelResponse,
  type RunHistoryReader,
  type RunRecord,
  type RunStore,
  type ServiceObservation
} from '../packages/agent-runtime/src/index.js';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

const SCRIPT_BASE = Date.parse('2026-09-19T00:00:00Z');
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'ws-1' } as const;

/**
 * Scripted model that records the transcript of every generate() call — the
 * behavioral evidence of what the model ACTUALLY saw each round, not what the
 * ledger could be read back as afterwards.
 */
class RecordingModelAdapter implements ModelClient {
  readonly id = 'recording';
  readonly transcripts: DriverTranscriptEntry[][] = [];
  private queue: ModelResponse[];

  constructor(responses: ModelResponse[]) {
    this.queue = [...responses];
  }

  async generate(request: ModelGenerateRequest): Promise<ModelResponse> {
    this.transcripts.push(structuredClone(request.transcript));
    const next = this.queue.shift();
    if (!next) return { content: 'scripted exhausted', toolCalls: [] };
    return next;
  }
}

const principalOf = (id: string): ExecutionPrincipal => ({
  tenantId: SCOPE.tenantId,
  workspaceId: SCOPE.workspaceId,
  subject: { kind: 'user', id },
  source: 'trusted-local',
  delegatedBy: null
});

interface StoreHandle {
  store: RunStore;
  pool?: Pool;
}

async function makeService(
  handle: StoreHandle,
  model: ModelClient,
  options: { history?: RunHistoryReader | null } = {}
) {
  const clockMs = { value: SCRIPT_BASE };
  const observations: ServiceObservation[] = [];
  let idSeq = 0;
  // Default: the production reader over the ledger. Pass null explicitly to
  // exercise the fail-closed "no history authority wired" path — the service
  // option is optional (not nullable), so null must OMIT the key entirely.
  const history =
    options.history === undefined ? createRunHistoryReader(handle.store) : options.history;
  const service = new AgentRunService({
    store: handle.store,
    targets: [new LocalTrustedTarget(model, builtinTestCapabilities())],
    authority: 'local-test',
    scope: SCOPE,
    workerId: 'w1',
    leaseTtlMs: 60_000,
    now: () => new Date(clockMs.value),
    makeId: (prefix) => `${prefix}_h${(idSeq++).toString(36).padStart(6, '0')}`,
    onObservation: (observation) => observations.push(observation),
    ...(history ? { history } : {})
  });
  return { service, observations };
}

/**
 * Narrows the round-20 submit union — these suites pin references to runs the
 * ledger accepted, so a refusal fails the test with its reason instead of a
 * TypeError on a missing property. (driveThreeRounds keeps its stricter
 * outcome === 'created' guard: duplicate/conflict also abort that script.)
 */
const runOf = (submitted: Awaited<ReturnType<AgentRunService['submit']>>) => {
  if (submitted.outcome === 'refused')
    throw new Error(`submission refused: ${submitted.reason} (${submitted.message})`);
  return submitted.run;
};

const getRunOrThrow = async (store: RunStore, runId: string): Promise<RunRecord> => {
  const run = await store.getRun(runId);
  if (!run) throw new Error(`run ${runId} missing`);
  return run;
};

/** Full three-round conversation driven through the real service loop. */
async function driveThreeRounds(
  handle: StoreHandle,
  service: AgentRunService
): Promise<{ alice: ExecutionPrincipal; run1: RunRecord; run2: RunRecord; run3: RunRecord }> {
  const alice = principalOf('alice');
  const round1 = await service.submit(
    { idempotencyKey: 'hist-r1-0001', prompt: 'round one', tools: ['test.echo'] },
    { principal: alice }
  );
  if (round1.outcome !== 'created') throw new Error(`round 1 not created: ${round1.outcome}`);
  await service.dispatchAll();
  const run1 = await getRunOrThrow(handle.store, runOf(round1).id);
  expect(run1.status).toBe('succeeded');

  const ref1 = referenceOfRun(run1);
  if (!ref1) throw new Error('round 1 carries no referenceable driver state');
  const round2 = await service.submit(
    { idempotencyKey: 'hist-r2-0001', prompt: 'round two', tools: ['test.echo'] },
    { principal: alice, history: { references: [ref1] } }
  );
  if (round2.outcome !== 'created') throw new Error(`round 2 not created: ${round2.outcome}`);
  await service.dispatchAll();
  const run2 = await getRunOrThrow(handle.store, round2.run.id);
  expect(run2.status).toBe('succeeded');

  const ref2 = referenceOfRun(run2);
  if (!ref2) throw new Error('round 2 carries no referenceable driver state');
  const round3 = await service.submit(
    { idempotencyKey: 'hist-r3-0001', prompt: 'round three', tools: [] },
    { principal: alice, history: { references: [ref1, ref2] } }
  );
  if (round3.outcome !== 'created') throw new Error(`round 3 not created: ${round3.outcome}`);
  await service.dispatchAll();
  const run3 = await getRunOrThrow(handle.store, round3.run.id);
  expect(run3.status).toBe('succeeded');
  expect(run3.output).toBe('round three done');
  return { alice, run1, run2, run3 };
}

/** H1 trusted multi-turn history: contract suite for the in-memory and PG ledgers. */
function runHistoryContract(name: string, make: () => Promise<StoreHandle>) {
  describe(`${name} run-history contract`, () => {
    it('records three rounds: roles/toolCalls verbatim, non-recursive, no duplicates', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        // round 1: tool call tc1, then final
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] },
        // round 2: a tool call with a COLLIDING id tc1, then final
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"second"}' }]
        },
        { content: 'round two done', toolCalls: [] },
        // round 3: final only
        { content: 'round three done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const { alice, run1, run2, run3 } = await driveThreeRounds(handle, service);

      // Round-1's own model calls: [user] then [user, assistant(tc1), tool]
      // (the final answer lands in run.output, not the transcript).
      expect(model.transcripts[0]).toHaveLength(1);
      expect(model.transcripts[1]).toHaveLength(3);
      // Round-9: round-2's first model call sees round-1's HISTORY
      // PROJECTION — its 3 ledger entries PLUS the final no-tool-round reply
      // ('round one done') as a derived assistant entry — then its own prompt.
      expect(model.transcripts[2]).toHaveLength(5);
      expect(model.transcripts[2]!.at(-1)).toMatchObject({ role: 'user', content: 'round two' });
      expect(
        model.transcripts[2]!.filter((entry) => entry.content === 'round one done')
      ).toHaveLength(1);
      expect(model.transcripts[2]!.at(-2)).toMatchObject({
        role: 'assistant',
        content: 'round one done'
      });
      // The round-3 view: run1's 4 projected entries + run2's 4 + its prompt.
      const view = model.transcripts.at(-1)!;
      expect(view).toHaveLength(9);
      // Round N never re-flattens round 1 (no recursive expansion) — and each
      // prior FINAL answer appears exactly once, as an assistant entry.
      expect(view.filter((entry) => entry.content === 'round one')).toHaveLength(1);
      expect(view.filter((entry) => entry.content === 'round two')).toHaveLength(1);
      expect(view.filter((entry) => entry.content === 'round one done')).toHaveLength(1);
      expect(view.filter((entry) => entry.content === 'round two done')).toHaveLength(1);
      // Roles survive verbatim — no "User:"/"Assistant:" string flattening.
      expect(view[0]).toMatchObject({ role: 'user', content: 'round one' });
      expect(view[1]!.role).toBe('assistant');
      expect(view[1]!.toolCalls?.[0]).toMatchObject({ id: `${run1.id}::tc1`, name: 'test.echo' });
      expect(view[2]).toMatchObject({
        role: 'tool',
        content: 'keeco',
        toolCallId: `${run1.id}::tc1`
      });
      expect(view[3]).toMatchObject({ role: 'assistant', content: 'round one done' });
      expect(view[4]).toMatchObject({ role: 'user', content: 'round two' });
      expect(view[5]!.toolCalls?.[0]).toMatchObject({ id: `${run2.id}::tc1`, name: 'test.echo' });
      expect(view[6]).toMatchObject({ role: 'tool', content: 'second' });
      expect(view[7]).toMatchObject({ role: 'assistant', content: 'round two done' });
      expect(view[8]).toMatchObject({ role: 'user', content: 'round three' });
      // The collision rewrite keeps assistant/tool pairing intact…
      expect(view[1]!.toolCalls?.[0]!.id).toBe(view[2]!.toolCallId);
      expect(view[5]!.toolCalls?.[0]!.id).toBe(view[6]!.toolCallId);
      // …and only exists in the DERIVED view: the source ledger rows are untouched.
      const ledger1 = await handle.store.getRun(run1.id);
      expect(
        isDriverState(ledger1?.driverState) &&
          ledger1?.driverState.transcript[1]!.toolCalls?.[0]!.id
      ).toBe('tc1');
      const ledger2 = await handle.store.getRun(run2.id);
      expect(
        isDriverState(ledger2?.driverState) &&
          ledger2?.driverState.transcript[1]!.toolCalls?.[0]!.id
      ).toBe('tc1');

      // A restarted process reads the SAME history back through the same reader.
      const reader = createRunHistoryReader(handle.store);
      const accepted = run3.input.history;
      expect(accepted).not.toBeNull();
      const reread = await reader.loadTranscript({
        principal: alice,
        scope: SCOPE,
        history: accepted!
      });
      expect(reread.ok).toBe(true);
      expect(reread.ok && reread.value).toEqual(view.slice(0, 8));
    });

    it('treats the same idempotency key with a different history as a conflict', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] },
        { content: 'plain done', toolCalls: [] },
        { content: 'plain done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-conf-0001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;

      const body = { idempotencyKey: 'hist-conf-0002', prompt: 'plain', tools: [] };
      const first = await service.submit(body, { principal: alice });
      expect(first.outcome).toBe('created');
      const replay = await service.submit(body, { principal: alice });
      expect(replay.outcome).toBe('duplicate');
      // Same key, same body, same principal — but now carrying history: the
      // accepted history is part of the idempotency digest, so this can never
      // quietly retell the run as a multi-turn continuation.
      const withHistory = await service.submit(body, {
        principal: alice,
        history: { references: [ref1] }
      });
      expect(withHistory.outcome).toBe('conflict');
    });

    it('refuses history references across principals and unprovable owners', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-own-0001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;

      // A different principal cannot continue alice's conversation.
      const bob = principalOf('bob');
      const cross = await service.submit(
        { idempotencyKey: 'hist-own-0002', prompt: 'continue', tools: [] },
        { principal: bob, history: { references: [ref1] } }
      );
      expect(cross).toMatchObject({ outcome: 'refused', reason: 'history_access_denied' });

      // A prior run whose ledger row carries NO persisted principal proves
      // nothing about ownership — fail closed rather than trusting the pin.
      const unowned = await service.submit({
        idempotencyKey: 'hist-own-0003',
        prompt: 'anonymous round',
        tools: []
      });
      await service.dispatchAll();
      const refUnowned = referenceOfRun(await getRunOrThrow(handle.store, runOf(unowned).id))!;
      const legacy = await service.submit(
        { idempotencyKey: 'hist-own-0004', prompt: 'continue', tools: [] },
        { principal: alice, history: { references: [refUnowned] } }
      );
      expect(legacy).toMatchObject({ outcome: 'refused', reason: 'history_access_denied' });

      // Refusals never reach the ledger: only the two seeded runs exist.
      const listed = await handle.store.listRuns(SCOPE, { limit: 10 });
      expect(listed).toHaveLength(2);
    });

    it('refuses drifted references: generation, version, digest, non-settled, missing', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] },
        { content: 'still running', toolCalls: [] }
      ]);
      const { service, observations } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-drift-001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;
      // A run left mid-flight: unfinished work is not history.
      const running = await service.submit(
        { idempotencyKey: 'hist-drift-002', prompt: 'never settles', tools: [] },
        { principal: alice }
      );
      const refRunning = referenceOfRun(await getRunOrThrow(handle.store, runOf(running).id))!;

      const drifts: { label: string; reference: unknown }[] = [
        { label: 'generation', reference: { ...ref1, leaseGeneration: ref1.leaseGeneration + 1 } },
        { label: 'version', reference: { ...ref1, driverVersion: ref1.driverVersion + 1 } },
        { label: 'digest', reference: { ...ref1, transcriptDigest: `sha256:${'0'.repeat(64)}` } },
        { label: 'non-settled', reference: refRunning },
        {
          label: 'missing',
          reference: {
            runId: 'run_h_missing00',
            leaseGeneration: 1,
            driverVersion: 1,
            transcriptDigest: `sha256:${'0'.repeat(64)}`
          }
        },
        { label: 'duplicate-reference', reference: undefined }
      ];
      let keySeq = 0;
      for (const drift of drifts) {
        if (drift.label === 'duplicate-reference') {
          const duplicate = await service.submit(
            { idempotencyKey: `hist-drift-d${(keySeq++).toString()}`, prompt: 'x', tools: [] },
            { principal: alice, history: { references: [ref1, ref1] } }
          );
          expect(duplicate).toMatchObject({ outcome: 'refused', reason: 'history_invalid' });
          continue;
        }
        const refused = await service.submit(
          { idempotencyKey: `hist-drift-${(keySeq++).toString()}`, prompt: 'x', tools: [] },
          { principal: alice, history: { references: [drift.reference] } }
        );
        expect(refused).toMatchObject({ outcome: 'refused', reason: 'history_drift' });
      }
      expect(observations.some((o) => o.name === 'run.history_refused')).toBe(true);
      // Malformed shapes are client-side invalid, not drift.
      const malformed = await service.submit(
        { idempotencyKey: 'hist-drift-badshape', prompt: 'x', tools: [] },
        { principal: alice, history: { references: [{ runId: 7 }] } }
      );
      expect(malformed).toMatchObject({ outcome: 'refused', reason: 'history_invalid' });
    });

    it('refuses history submissions when no history reader is wired (fail closed)', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] }
      ]);
      const { service: withReader } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await withReader.submit(
        { idempotencyKey: 'hist-noread-001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await withReader.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;

      // A service without the history authority must refuse the reference —
      // never accept it and execute as an empty-history run.
      const { service: withoutReader } = await makeService(
        handle,
        new RecordingModelAdapter([{ content: 'should never run', toolCalls: [] }]),
        { history: null }
      );
      const refused = await withoutReader.submit(
        { idempotencyKey: 'hist-noread-002', prompt: 'continue', tools: [] },
        { principal: alice, history: { references: [ref1] } }
      );
      expect(refused).toMatchObject({ outcome: 'refused', reason: 'history_unavailable' });
      const listed = await handle.store.listRuns(SCOPE, { limit: 10 });
      expect(listed).toHaveLength(1);
    });

    it('fails a restarted run whose accepted history no longer validates (never empty-history success)', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-crash-001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const run1 = await getRunOrThrow(handle.store, runOf(round1).id);
      const ref1 = referenceOfRun(run1)!;

      // The submission was accepted (history sealed) but the process died
      // before its first model call — the crash window, seeded straight into
      // the ledger exactly the way a restart would find it.
      const accepted = await createRunHistoryReader(handle.store).validate({
        principal: alice,
        scope: SCOPE,
        references: [ref1]
      });
      if (!accepted.ok) throw new Error('reference must validate before the crash seeding');
      await handle.store.submitRun({
        runId: 'run_h_crash0001',
        taskId: 'task_h_crash1',
        ...SCOPE,
        authority: 'local-test',
        idempotencyKey: 'hist-crash-002',
        idempotencyDigest: 'digest-crash-2',
        prompt: 'continue after crash',
        tools: [],
        budget: { maxCalls: 10, maxAttemptsPerCall: 3, runDeadlineMs: 3_600_000 },
        binding: null,
        principal: alice,
        history: accepted.value,
        now: new Date(SCRIPT_BASE)
      });
      await handle.store.saveCheckpoint({
        id: 'cp_h_crash0001',
        runId: 'run_h_crash0001',
        generation: 1,
        state: initialDriverState('continue after crash'),
        reason: 'initial',
        now: new Date(SCRIPT_BASE)
      });
      await handle.store.advanceDriver(
        'run_h_crash0001',
        0,
        { status: 'running', driverState: initialDriverState('continue after crash') },
        new Date(SCRIPT_BASE)
      );

      // The referenced run drifts before the restart adopts the crashed run:
      // a later ledger write (recovered write / corruption) moves its driver
      // version past the pinned reference.
      const driftedState = isDriverState(run1.driverState) ? run1.driverState : null;
      if (!driftedState) throw new Error('run1 has no driver state');
      await handle.store.advanceDriver(
        run1.id,
        run1.driverVersion,
        {
          driverState: {
            ...driftedState,
            transcript: [...driftedState.transcript, { role: 'user', content: 'late write' }]
          }
        },
        new Date(SCRIPT_BASE + 5_000)
      );

      // Restart: recovery adopts the crashed run, re-reads its accepted
      // history through the same reader, the pin no longer matches — the run
      // FAILS. It must never execute as an empty-history success.
      const restartModel = new RecordingModelAdapter([
        { content: 'must never be called', toolCalls: [] }
      ]);
      const { service: restarted } = await makeService(handle, restartModel);
      await restarted.recover();
      const crashed = await handle.store.getRun('run_h_crash0001');
      expect(crashed?.status).toBe('failed');
      expect(crashed?.failure?.code).toBe('history_unavailable');
      // Zero model calls: the anomaly was caught before the wire, not after.
      expect(restartModel.transcripts).toHaveLength(0);
    });

    it('closes the submit crash window through the exact idempotency lookup', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-lookup-001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;

      const body = { idempotencyKey: 'hist-lookup-002', prompt: 'continue', tools: [] };
      const round2 = await service.submit(body, {
        principal: alice,
        history: { references: [ref1] }
      });
      expect(round2.outcome).toBe('created');

      // The crash-window read: exact (scope, key) hit, digest verifiable by
      // the caller, accepted history intact — no run-list scan involved.
      const found = await service.findRunByIdempotencyKey('hist-lookup-002');
      expect(found?.id).toBe(round2.outcome === 'created' && round2.run.id);
      expect(found?.idempotencyDigest).toBe(
        AgentRunService.digest(
          body,
          alice,
          found?.input.history ? found.input.history.digest : null
        )
      );
      expect(found?.input.principal?.subject).toMatchObject({ kind: 'user', id: 'alice' });
      // Unknown keys and foreign scopes find nothing.
      expect(await service.findRunByIdempotencyKey('hist-lookup-nope')).toBeNull();
    });

    it('readRunProjection enforces the same ownership on the load/replay path', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        {
          content: null,
          toolCalls: [{ id: 'tc1', name: 'test.echo', arguments: '{"text":"keeco"}' }]
        },
        { content: 'round one done', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-proj-0001', prompt: 'round one', tools: ['test.echo'] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;

      const reader = createRunHistoryReader(handle.store);
      const own = await reader.readRunProjection({
        principal: alice,
        scope: SCOPE,
        reference: ref1
      });
      expect(own.ok).toBe(true);
      // Round-9: the replay projection includes the final reply (4 entries).
      expect(own.ok && own.value.entries).toHaveLength(4);
      expect(own.ok && own.value.entries[0]).toMatchObject({ role: 'user', content: 'round one' });
      expect(own.ok && own.value.entries[3]).toMatchObject({
        role: 'assistant',
        content: 'round one done'
      });
      const foreign = await reader.readRunProjection({
        principal: principalOf('bob'),
        scope: SCOPE,
        reference: ref1
      });
      expect(foreign).toMatchObject({ ok: false, reason: 'history_owner_mismatch' });
    });

    it("round-9: a no-tool round's final reply is the next round's assistant context", async () => {
      const handle = await make();
      // Two plain no-tool rounds: each transcript is exactly [user], the
      // answer lives only in finalOutput — the round-8 gap this closes.
      const model = new RecordingModelAdapter([
        { content: 'the answer is forty-two', toolCalls: [] },
        { content: 'noted, thanks', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-final-0001', prompt: 'ultimate question', tools: [] },
        { principal: alice }
      );
      await service.dispatchAll();
      const run1 = await getRunOrThrow(handle.store, runOf(round1).id);
      expect(run1.output).toBe('the answer is forty-two');
      const ref1 = referenceOfRun(run1)!;

      const round2 = await service.submit(
        { idempotencyKey: 'hist-final-0002', prompt: 'multiply it by ten', tools: [] },
        { principal: alice, history: { references: [ref1] } }
      );
      await service.dispatchAll();
      expect(round2.outcome).toBe('created');
      // Round-2's model saw: round-1's [user, assistant(forty-two)] + its own
      // prompt — the FIRST round's answer is real model context now.
      expect(model.transcripts[1]).toHaveLength(3);
      expect(model.transcripts[1]![0]).toMatchObject({
        role: 'user',
        content: 'ultimate question'
      });
      expect(model.transcripts[1]![1]).toMatchObject({
        role: 'assistant',
        content: 'the answer is forty-two'
      });
      expect(model.transcripts[1]![2]).toMatchObject({
        role: 'user',
        content: 'multiply it by ten'
      });
    });

    it('round-9: the reference digest covers the final output (tampering drifts)', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        { content: 'the answer is forty-two', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-tamper-0001', prompt: 'ultimate question', tools: [] },
        { principal: alice }
      );
      await service.dispatchAll();
      const run1 = await getRunOrThrow(handle.store, runOf(round1).id);
      const ref1 = referenceOfRun(run1)!;
      const state = isDriverState(run1.driverState) ? run1.driverState : null;
      if (!state) throw new Error('run1 has no driver state');

      // A later ledger write rewrites ONLY the final output — under policy v1
      // this was invisible to the digest; v2 pins it with the transcript. The
      // probe reference pins the POST-write version but the PRE-write digest,
      // so version/generation checks pass and only the digest can refuse.
      await handle.store.advanceDriver(
        run1.id,
        run1.driverVersion,
        { driverState: { ...state, finalOutput: 'the answer is zero' } },
        new Date(SCRIPT_BASE + 5_000)
      );
      const drifted = await createRunHistoryReader(handle.store).validate({
        principal: alice,
        scope: SCOPE,
        references: [{ ...ref1, driverVersion: ref1.driverVersion + 1 }]
      });
      expect(drifted).toMatchObject({ ok: false, reason: 'history_digest_drift' });
    });

    it('round-9: a policy-v1 accepted history is refused, never re-interpreted', async () => {
      const handle = await make();
      const model = new RecordingModelAdapter([
        { content: 'the answer is forty-two', toolCalls: [] }
      ]);
      const { service } = await makeService(handle, model);
      const alice = principalOf('alice');
      const round1 = await service.submit(
        { idempotencyKey: 'hist-v1-0001', prompt: 'ultimate question', tools: [] },
        { principal: alice }
      );
      await service.dispatchAll();
      const ref1 = referenceOfRun(await getRunOrThrow(handle.store, runOf(round1).id))!;
      const reader = createRunHistoryReader(handle.store);
      const accepted = await reader.validate({
        principal: alice,
        scope: SCOPE,
        references: [ref1]
      });
      if (!accepted.ok) throw new Error('reference must validate first');

      // Same digest, same references — but minted under an older policy whose
      // digest did not cover the final reply: exact policy match or refusal.
      const v1 = { ...accepted.value, policyVersion: 1 };
      const refused = await reader.loadTranscript({ principal: alice, scope: SCOPE, history: v1 });
      expect(refused).toMatchObject({ ok: false, reason: 'history_invalid' });
    });
  });
}

runHistoryContract('in-memory', async () => ({ store: new InMemoryRunStore() }));

const databaseConfig = resolve('.local/test-database.yaml');
const databaseHandles: { pool: Pool; schema: string }[] = [];
afterEach(async () => {
  for (const { pool, schema } of databaseHandles.splice(0)) {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  }
});
if (existsSync(databaseConfig)) {
  runHistoryContract('PostgreSQL', async () => {
    const config = await loadConfig(databaseConfig);
    if (!config.database) throw new Error('Integration database is not configured');
    const schema = `history_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    databaseHandles.push({ pool, schema });
    await migrateTestSchema(pool, schema);
    return { store: new PgRunStore(pool), pool };
  });
}

describe('run submit wire schema (H1: principal/history never travel on the wire)', () => {
  it('rejects bodies carrying principal or history', () => {
    const base = { idempotencyKey: 'wire-0001', prompt: 'hello' };
    expect(runSubmitSchema.safeParse(base).success).toBe(true);
    expect(
      runSubmitSchema.safeParse({
        ...base,
        principal: { subject: { kind: 'user', id: 'alice' } }
      }).success
    ).toBe(false);
    expect(
      runSubmitSchema.safeParse({
        ...base,
        history: { references: [], digest: `sha256:${'0'.repeat(64)}`, policyVersion: 1 }
      }).success
    ).toBe(false);
  });
});
