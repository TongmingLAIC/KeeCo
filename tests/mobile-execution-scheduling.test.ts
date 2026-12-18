import { DatabaseSync } from 'node:sqlite';
import { SessionService } from '@keeco/session/portable';
import { sqliteEngine } from '@keeco/storage/driver';
import { expect, it, vi } from 'vitest';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import {
  buildTrustedChatEntries,
  type TrustedChatServices
} from '../apps/mobile/host/trusted-chat-entries.js';
import { SqliteRunStore } from '../packages/agent-runtime/src/store/sqlite.js';
import { createPersonalLocalSessionLoop } from '../packages/execution-plane/src/personal-local-session-execution.js';
import { LocalSessionAdmission } from '../packages/plugins/src/modules/sessions/service/src/admission-local.js';
import { SqlAdmissionRunPort } from '../packages/plugins/src/modules/sessions/service/src/delegation-admission-run-port.js';
import { openSqliteSessionStore } from '../packages/plugins/src/modules/sessions/service/src/sqlite.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

function mobileLoop() {
  const recover = vi.fn(async () => 0);
  const dispatchReady = vi.fn(async () => 0);
  const scan = vi.fn(async () => []);
  const hasRunWork = vi.fn(async () => false);
  const nextWakeInMs = vi.fn(async (): Promise<number | null> => null);
  const recoverCapabilities = vi.fn(async () => {});
  const loop = createPersonalLocalSessionLoop({
    runs: { recover, dispatchReady },
    service: {} as never,
    admission: { scanSessionsNeedingAdvance: scan } as never,
    store: {} as never,
    runFacts: {} as never,
    recoverCapabilities,
    idle: { maxIntervalMs: 60_000, hasRunWork, nextWakeInMs },
    unref: false
  });
  loop.start();
  loop.kick();
  return { loop, scan, recover, dispatchReady, hasRunWork, nextWakeInMs, recoverCapabilities };
}

it('backs off only an empty mobile ledger and wakes immediately on input and resume', async () => {
  vi.useFakeTimers();
  const { loop, scan, recover, dispatchReady, hasRunWork } = mobileLoop();
  try {
    await vi.advanceTimersByTimeAsync(134_999);
    expect(scan).toHaveBeenCalledTimes(5); // 0, 5, 15, 35, 75 seconds
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledTimes(6);
    expect(recover).not.toHaveBeenCalled();
    hasRunWork.mockResolvedValue(true);
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(dispatchReady).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(recover).toHaveBeenCalledTimes(3);
    await loop.pause();
    loop.kick();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(vi.getTimerCount()).toBe(0);
    loop.resume();
    loop.start();
    loop.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(recover).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    await loop.stop();
    vi.useRealTimers();
  }
});

it('wakes explicit queue submissions after backoff without waiting for a run to start', async () => {
  vi.useFakeTimers();
  const { loop, scan } = mobileLoop();
  try {
    const submitLocalInput: TrustedChatServices['submitLocalInput'] = (submit) => submit(undefined);
    const entries = buildTrustedChatEntries(
      () =>
        ({
          submitLocalInput,
          service: { submit: async () => ({ ok: true, disposition: 'queued' }) },
          pump: loop,
          controlEntries: new Map()
        }) as unknown as TrustedChatServices,
      async () => ({
        kind: 'local-owner',
        ownerId: 'owner',
        deviceId: 'device',
        deviceName: 'phone',
        scope: { userId: 'u', tenantId: 't', status: 'active' }
      }),
      'personal',
      undefined
    );
    await vi.advanceTimersByTimeAsync(75_000);
    expect(scan).toHaveBeenCalledTimes(5);
    await entries.get('session.input.submit')!({
      kind: 'queue',
      text: '待办',
      submissionToken: 'queue-submission-123'
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledTimes(6);
  } finally {
    await loop.stop();
    vi.useRealTimers();
  }
});

it('preserves the live recovery cadence and catches a deadline crossed during a slow pass', async () => {
  vi.useFakeTimers();
  const { loop, recover, hasRunWork, nextWakeInMs, recoverCapabilities } = mobileLoop();
  try {
    hasRunWork.mockResolvedValue(true);
    recover.mockImplementationOnce(async () => {
      await new Promise((done) => setTimeout(done, 2_000));
      return 0;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recover).toHaveBeenCalledTimes(2);
    const due = Date.now() + 1_000;
    nextWakeInMs.mockImplementation(async () => due - Date.now());
    recover.mockImplementationOnce(async () => {
      await new Promise((done) => setTimeout(done, 2_000));
      return 0;
    });
    loop.kick();
    await vi.advanceTimersByTimeAsync(2_001);
    expect(recoverCapabilities).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(recoverCapabilities).toHaveBeenCalledTimes(4);
  } finally {
    await loop.stop();
    vi.useRealTimers();
  }
});

it('coalesces new input during a pending deadline read and discards the stale wait', async () => {
  vi.useFakeTimers();
  const { loop, scan, nextWakeInMs } = mobileLoop();
  const gate = Promise.withResolvers<number | null>();
  try {
    nextWakeInMs.mockReturnValueOnce(gate.promise);
    await vi.advanceTimersByTimeAsync(0);
    loop.kick();
    loop.kick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(scan).toHaveBeenCalledOnce();
    gate.resolve(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(scan).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    gate.resolve(null);
    await loop.stop();
    vi.useRealTimers();
  }
});

it('clips idle waits to the next goal and retries failed or overdue work without spinning', async () => {
  vi.useFakeTimers();
  const { loop, recoverCapabilities, recover, nextWakeInMs, hasRunWork } = mobileLoop();
  try {
    let due = Date.now() + 19_000;
    nextWakeInMs.mockImplementation(async () => due - Date.now());
    await vi.advanceTimersByTimeAsync(16_000);
    expect(recoverCapabilities).toHaveBeenCalledTimes(3);
    due = Date.now() + 700;
    loop.kick();
    await vi.advanceTimersByTimeAsync(699);
    expect(recoverCapabilities).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(recoverCapabilities).toHaveBeenCalledTimes(5);
    recoverCapabilities.mockRejectedValueOnce(new Error('wake failed'));
    nextWakeInMs.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recover).toHaveBeenCalledOnce();
    hasRunWork.mockRejectedValueOnce(new Error('ledger unavailable'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(recover).toHaveBeenCalledTimes(2);
  } finally {
    await loop.stop();
    vi.useRealTimers();
  }
});

it('checks live runs for revocation even when an attached note is the only input', async () => {
  const driver = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  try {
    const runs = await SqliteRunStore.open(driver);
    const sessions = await openSqliteSessionStore(driver);
    const now = new Date().toISOString();
    const engine = sqliteEngine(driver);
    const admission = new LocalSessionAdmission(
      engine,
      new SqlAdmissionRunPort(engine),
      undefined,
      {
        ignoreAttachedNotes: true
      }
    );
    await driver.query(
      "INSERT INTO sessions(id,tenant_id,workspace_id,owner_id,created_at,updated_at) VALUES('s','t','w','u',?,?)",
      [now, now]
    );
    const append = (kind: string, status: string, seq: number) =>
      driver.query(
        `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,kind,content,status,created_at,updated_at)
         VALUES(?,'s','t',?,'human','u',?,'null',?,?,?)`,
        [String(seq), seq, kind, status, now, now]
      );
    await append('context', 'attached', 1);
    expect(await admission.scanSessionsNeedingAdvance(1)).toEqual([]);
    await append('queue', 'attached', 2);
    expect(await admission.scanSessionsNeedingAdvance(1)).toEqual([
      { sessionId: 's', tenantId: 't' }
    ]);
    await driver.query("UPDATE session_inputs SET status='queued' WHERE kind='queue'");
    expect(await admission.scanSessionsNeedingAdvance(1)).toHaveLength(1);
    await driver.query("UPDATE session_inputs SET status='canceled' WHERE kind='queue'");
    expect(await admission.scanSessionsNeedingAdvance(1)).toEqual([]);
    await driver.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,session_id,run_role,authority,idempotency_key,idempotency_digest,
           status,input,budget,usage,lease_generation,barrier,driver_state,execution_kind,created_at,updated_at)
       VALUES('r','t','w','s','root','local','key','digest','running','{}','{}','{}',0,'{}','{}','harness',?,?)`,
      [now, now]
    );
    expect(await admission.scanSessionsNeedingAdvance(1)).toHaveLength(1);
    expect(await runs.hasUnfinishedExecution()).toBe(true);
    const cancelRun = vi.fn(async () => true);
    let revoked = false;
    const service = new SessionService({
      store: sessions,
      admission,
      execution: {
        preflight: async () => ({ ok: true }),
        submitRun: async () => ({ outcome: 'refused', reason: 'unexpected input' }),
        revalidateRun: async () => (revoked ? { ok: false, reason: 'revoked' } : { ok: true }),
        cancelRun
      }
    });
    const onSessionError = vi.fn();
    const loop = createPersonalLocalSessionLoop({
      runs: { recover: async () => 0, dispatchReady: async () => 0 },
      store: sessions,
      admission,
      service,
      runFacts: { getRun: async () => null },
      idle: {
        maxIntervalMs: 60_000,
        hasRunWork: () => runs.hasUnfinishedExecution(),
        nextWakeInMs: async () => null
      },
      onSessionError,
      unref: false
    });
    vi.useFakeTimers();
    try {
      loop.start();
      loop.kick();
      await vi.advanceTimersByTimeAsync(4_999);
      expect(cancelRun).not.toHaveBeenCalled();
      revoked = true;
      await vi.advanceTimersByTimeAsync(1);
      expect(onSessionError).not.toHaveBeenCalled();
      expect(cancelRun).toHaveBeenCalledWith('t', 'r');
    } finally {
      await loop.stop();
      vi.useRealTimers();
    }
  } finally {
    await driver.close();
  }
});

it('keeps leased and queued work active and reads the earliest owned active goal', async () => {
  const driver = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  try {
    const runs = await SqliteRunStore.open(driver);
    const sessions = await openSqliteSessionStore(driver);
    expect(await runs.hasUnfinishedExecution()).toBe(false);
    expect(await sessions.nextGoalWake()).toBeNull();
    const now = new Date().toISOString();
    await driver.query(
      `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,
           status,input,budget,usage,lease_generation,barrier,driver_state,execution_kind,created_at,updated_at)
       VALUES('r','t','w','local','key','digest','canceled','{}','{}','{}',0,'{}','{}','harness',?,?)`,
      [now, now]
    );
    await driver.query(
      `INSERT INTO agent_attempts(id,call_id,run_id,generation,target_id,status,lease_expires_at,dispatched_at)
       VALUES('a','call','r',0,'target','in-flight',?,?)`,
      [now, now]
    );
    expect(await runs.hasUnfinishedExecution()).toBe(true);
    await driver.query("UPDATE agent_attempts SET status='stale'");
    await driver.query("INSERT INTO agent_outbox(run_id,generation,created_at) VALUES('r',0,?)", [
      now
    ]);
    expect(await runs.hasUnfinishedExecution()).toBe(true);
    await driver.query("UPDATE agent_runs SET execution_scope='other'");
    expect(await runs.hasUnfinishedExecution()).toBe(false);
    for (const [id, status, scope, delay] of [
      ['later', 'active', null, 9000],
      ['paused', 'paused', null, 1000],
      ['foreign', 'active', 'other', 2000],
      ['first', 'active', null, 3000]
    ] as const) {
      await driver.query(
        `INSERT INTO session_goals(id,session_id,tenant_id,objective,status,execution_scope,next_wake,created_at,updated_at)
         VALUES(?,?,'t','goal',?,?,?,?,?)`,
        [id, id, status, scope, new Date(Date.parse(now) + delay).toISOString(), now, now]
      );
    }
    expect(await sessions.nextGoalWake()).toEqual(new Date(Date.parse(now) + 3000));
    await driver.query("UPDATE session_goals SET next_wake=? WHERE id='later'", [now]);
    expect(await sessions.nextGoalWake()).toEqual(new Date(now));
    await driver.query("UPDATE session_goals SET status='paused' WHERE id='later'");
    expect(await sessions.nextGoalWake()).toEqual(new Date(Date.parse(now) + 3000));
  } finally {
    await driver.close();
  }
});
