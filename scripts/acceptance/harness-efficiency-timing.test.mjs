import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SessionRunProjection } from '@keeco/session';
import { observeHarnessTimings, startHarnessTiming } from '@keeco/harness';
import { observeProcess, profileWindow, wallTime } from './harness-efficiency-timing.mjs';

test('a reused loopback connection tracks the current attempt with one close listener', (t) => {
  const trace = observeProcess();
  t.after(() => trace.close());
  const socket = Object.assign(new EventEmitter(), { localPort: 12345 });
  const receive = () => trace.identify({ socket: { remotePort: socket.localPort } });
  const send = () =>
    channel('http.client.request.start').publish({ request: { host: '127.0.0.1', socket } });
  for (let i = 0; i < 30; i++) {
    const attemptId = String(i);
    channel('keeco.model.attempt').publish({ attemptId });
    channel('keeco.model.transport').runStores({ attemptId }, send);
    assert.equal(receive().attemptId, attemptId);
  }
  assert.equal(socket.listenerCount('close'), 1);
  send();
  assert.equal(receive(), undefined);
  socket.emit('close');
  assert.equal(socket.listenerCount('close'), 0);
});

test('nested work is clipped, overlapping streams are charged once, and retries stay in their step', () => {
  const span = (startedAt, endedAt) => ({ startedAt, endedAt });
  const calls = [
    { ...span(2, 6), purpose: 'model', callId: 'a' },
    { ...span(7, 9), purpose: 'model', callId: 'a' },
    { ...span(4, 8), purpose: 'tool-review' },
    { ...span(10, 12), purpose: 'model', callId: 'b' },
    { ...span(8, 21), purpose: 'session-title' }
  ];
  assert.equal(wallTime(calls, 5, 12), 7);
  const timings = [
    { name: 'agent.preStep', ...span(1, 2) },
    { name: 'tool.execute', ...span(5, 10) }
  ];
  const operations = [
    {
      source: 'host',
      label: 'ledger.allCalls',
      elapsedMs: 3,
      gateMs: 0.5,
      prepareMs: 0.25,
      workerMs: 1,
      statements: 1,
      failed: false,
      readBytes: 40,
      writeBytes: 0,
      ...span(0, 3)
    },
    {
      source: 'hydrate',
      label: 'run.get',
      statements: 1,
      failed: false,
      readBytes: 60,
      writeBytes: 0,
      ...span(6, 10)
    },
    {
      source: 'items',
      label: 'other.read',
      statements: 1,
      failed: false,
      readBytes: 30,
      writeBytes: 0,
      ...span(14, 17)
    }
  ];
  const row = profileWindow(0, 14, calls, timings, operations);
  assert.equal(row.observedWallMs, 12);
  assert.equal(row.modelMs, 9);
  assert.equal(row.hostMs, 5);
  assert.equal(row.firstStepWaitMs, 1);
  assert.equal(row.storage.readBytes, 100);
  assert.deepEqual(row.storage.sums, {
    measured: 1,
    gateMs: 0.5,
    prepareMs: 0.25,
    workerMs: 1,
    roundTripMs: 1.25
  });
  assert.equal(row.storageBySource.hydrate.sums, undefined);
  assert.equal(row.storageBySource.hydrate.readBytes, 60);
  assert.equal(row.steps[0].allCalls.readBytes, 40);
  assert.deepEqual(
    row.steps.map((s) => [s.attempts, s.hostMs]),
    [
      [2, 2],
      [1, 1]
    ]
  );
  assert.equal(row.settlementTailMs, 2);
});

test('only a committed main settlement for the accepted session and input can stop the clock', async () => {
  let fail = true;
  const projection = new SessionRunProjection({
    admission: { listInputs: async () => [] },
    store: {
      eventHead: async () => 1,
      appendEvents: async () => {
        if (fail) throw Error('commit failed');
      }
    }
  });
  const trace = observeProcess();
  const store = { getRun: async () => null };
  const capture = trace.capture({ observeOperations: () => () => {} }, 's', store);
  const settle = (runId, runRole = 'root', sessionId = 's', inputSeq = 3) =>
    projection.projectRunSettlement(
      {},
      sessionId,
      {
        runId,
        runRole,
        sourceInputSeq: 1,
        answeringInputSeq: inputSeq,
        status: 'succeeded',
        output: 'private'
      },
      new Date()
    );
  try {
    await assert.rejects(settle('failed'), /commit failed/);
    fail = false;
    await settle('other', 'root', 'other');
    await settle('child', 'child');
    await settle('prior', 'root', 's', 2);
    await settle('main');
    await settle('replay');
    const event = await capture.wait(3, 100, 0, () => assert.fail());
    assert.equal(event.runId, 'main');
    assert.equal(JSON.stringify(event).includes('private'), false);
    assert.equal(await capture.wait(4, 5, 0, () => assert.fail()), null);
  } finally {
    capture.stop();
    trace.close();
  }
});

test('timing observers cannot change the measured operation and are disabled after disposal', () => {
  assert.equal(startHarnessTiming('test'), undefined);
  const ticks = [];
  const bad = observeHarnessTimings(() => {
    throw Error('broken');
  });
  const good = observeHarnessTimings((row) => ticks.push(row));
  try {
    startHarnessTiming('test')();
    assert.equal(ticks[0].name, 'test');
    assert(ticks[0].elapsedMs >= 0);
  } finally {
    bad();
    good();
  }
  assert.equal(startHarnessTiming('test'), undefined);
});
