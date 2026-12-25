import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { localRunLedger } from '../apps/api/src/local-run-ledger.js';
import { nativeFinalizationRefusal } from '../packages/execution-plane/dist/harness/plan-progress.js';

it('recovers a long Run through finite result batches while preserving every durable record', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-office-receipts-'));
  const db = await SqliteDatabase.open(join(directory, 'ledger.sqlite'));
  try {
    // Storage read contract only: no model behavior or admission is simulated.
    await db.query(`CREATE TABLE agent_call_correlations (
      run_id TEXT, call_id TEXT, attempt_id TEXT, runtime_call_id TEXT,
      provider_or_tool TEXT, kind TEXT, dispatch_state TEXT, writer_fence TEXT,
      intent_recorded_at TEXT, receipt_recorded_at TEXT, receipt TEXT, intent TEXT,
      pin_capability TEXT GENERATED ALWAYS AS (json_extract(intent, '$.executionPin.capability')) VIRTUAL,
      PRIMARY KEY(run_id,call_id))`);
    const large = JSON.stringify({
      request: { messages: [{ role: 'user', content: 'x'.repeat(900 * 1024) }] }
    });
    for (let i = 0; i < 20; i++)
      await db.query(
        'INSERT INTO agent_call_correlations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          'run',
          `call-${i}`,
          'attempt',
          null,
          'provider',
          'model',
          'completed',
          null,
          `2026-11-12T00:00:${String(i).padStart(2, '0')}Z`,
          '2026-11-12',
          '{"outcome":"succeeded","result":{}}',
          large
        ]
      );
    const ledger = localRunLedger(db);
    expect((await ledger.loadCorrelations('run')).map((row) => row.callId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `call-${i}`)
    );
    expect(await ledger.loadCorrelations('run', [])).toEqual([]);
    expect((await ledger.loadCorrelations('run', ['call-3'])).map((row) => row.callId)).toEqual([
      'call-3'
    ]);
    expect(
      await ledger.loadCorrelationsBatch([
        { runId: 'run', callId: 'call-2' },
        { runId: 'run', callId: 'call-2' }
      ])
    ).toHaveLength(1);
    expect(await ledger.hasCorrelation('run', 'call-3')).toBe(true);
    expect(await ledger.hasCorrelation('other', 'call-3')).toBe(false);
    expect(await ledger.hasCorrelation('run', 'missing')).toBe(false);
    const review = { request: { purpose: 'tool-review' } };
    const intent = {
      executionPin: { capability: 'agent.finish' },
      arguments: {},
      schemaDigest: 'schema',
      sideEffect: 'none'
    };
    const batch = [
      { id: 'finish', name: 'agent.finish', arguments: '{}' },
      { id: 'late', name: 'workspace.files.write', arguments: '{}' }
    ];
    await db.query("UPDATE agent_call_correlations SET intent = ? WHERE call_id = 'call-1'", [
      JSON.stringify(review)
    ]);
    await db.query(
      "UPDATE agent_call_correlations SET kind = 'tool', intent = ? WHERE call_id = 'call-2'",
      [JSON.stringify(intent)]
    );
    await db.query("UPDATE agent_call_correlations SET receipt = ? WHERE call_id = 'call-19'", [
      JSON.stringify({ outcome: 'succeeded', result: { toolCalls: batch } })
    ]);
    const progress = await ledger.loadProgressCorrelations('run');
    const full = await ledger.loadCorrelations('run');
    expect(progress).toEqual(
      full.map(({ modelInput, ...record }) =>
        modelInput?.request.purpose
          ? { ...record, requestPurpose: modelInput.request.purpose }
          : record
      )
    );
    expect(full[1]?.modelInput).toEqual(review);
    expect(progress[1]?.requestPurpose).toBe('tool-review');
    expect(progress[2]?.intent).toEqual(intent);
    expect(await ledger.loadProgressCorrelations('run', ['call-1', 'call-2'])).toEqual(
      progress.slice(1, 3)
    );
    expect(nativeFinalizationRefusal('run', progress, 'finish')).toMatch(/Observe work/);
    expect(nativeFinalizationRefusal('run', progress, 'finish')).toEqual(
      nativeFinalizationRefusal('run', full, 'finish')
    );
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reads complete ordered event intervals beyond the result budget without importing later appends', async () => {
  const { readSessionEvents } = await import('../packages/plugin-platform/src/session-log.js');
  const directory = await mkdtemp(join(tmpdir(), 'keeco-office-events-'));
  const db = await SqliteDatabase.open(join(directory, 'events.sqlite'));
  try {
    await db.query(
      'CREATE TABLE agent_session_events (runtime_session_id TEXT, seq INTEGER, event TEXT, PRIMARY KEY(runtime_session_id,seq))'
    );
    for (let seq = 0; seq < 20; seq++)
      await db.query('INSERT INTO agent_session_events VALUES (?, ?, ?)', [
        'session',
        seq,
        JSON.stringify({ seq, data: 'x'.repeat(900 * 1024) })
      ]);
    const read = (from: number, to: number) =>
      readSessionEvents((sql, params) => db.query(sql, [...params]), 'session', from, to);
    expect((await read(0, 19)).map((event) => event.seq)).toEqual(
      Array.from({ length: 19 }, (_, i) => i)
    );
    expect(await read(5, 5)).toEqual([]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
