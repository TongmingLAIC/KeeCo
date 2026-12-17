import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getCallSites } from 'node:util';
import { channel } from 'node:diagnostics_channel';
import { observeRunSettlements } from '@keeco/session';
import { observeHarnessTimings } from '@keeco/harness';

const round = (ms) => Math.round(ms * 1000) / 1000;
const end = (row) => row.endedAt ?? row.startedAt + row.elapsedMs;

// Union of clipped half-open intervals. A multi-statement transaction or a
// polling read can overlap the model stream, a tool and other storage calls.
export function wallTime(rows, from, to) {
  let through = from;
  let total = 0;
  for (const row of rows.toSorted((a, b) => a.startedAt - b.startedAt)) {
    const until = Math.min(to, end(row));
    total += Math.max(0, until - Math.max(through, row.startedAt));
    through = Math.max(through, until);
  }
  return round(total);
}

function storageTotals(rows, from, to) {
  // Full operation sums can overlap. Only wallMs is clipped to the window.
  let measured = 0,
    gate = 0,
    prepare = 0,
    worker = 0,
    roundTrip = 0;
  const totals = {
    count: rows.length,
    statements: 0,
    readBytes: 0,
    writeBytes: 0,
    failed: 0,
    wallMs: wallTime(rows, from, to)
  };
  for (const row of rows) {
    if (row.workerMs !== undefined) {
      measured++;
      gate += row.gateMs;
      prepare += row.prepareMs;
      worker += row.workerMs;
      roundTrip += row.elapsedMs - row.gateMs - row.prepareMs - row.workerMs;
    }
    for (const key of ['statements', 'readBytes', 'writeBytes', 'failed'])
      totals[key] += Number(row[key]);
  }
  return measured
    ? {
        ...totals,
        sums: {
          measured,
          gateMs: round(gate),
          prepareMs: round(prepare),
          workerMs: round(worker),
          roundTripMs: round(roundTrip)
        }
      }
    : totals;
}

function groups(rows, key, summarize) {
  return Object.fromEntries(
    Object.entries(Object.groupBy(rows, key)).map(([k, group]) => [k, summarize(group)])
  );
}

export function profileWindow(from, to, calls, timings, operations) {
  const inside = (row) => row.startedAt < to && end(row) > from;
  const db = operations.filter(inside);
  const stages = timings.filter(inside);
  const model = calls.filter((call) => call.purpose !== 'session-title' && inside(call));
  const wall = (rows) => wallTime(rows, from, to);
  const storage = (rows) => storageTotals(rows, from, to);
  const modelMs = wall(model);
  const stagesByName = groups(
    stages,
    (row) => row.name,
    (rows) => ({ count: rows.length, wallMs: wall(rows) })
  );
  const prepare = stages.find((row) => row.name === 'agent.preStep');
  const main = model.filter((call) => call.purpose === 'model');
  const steps = [];
  let cursor = from;
  for (const attempts of Map.groupBy(main, (row) => row.callId ?? row.logicalRequestId).values()) {
    const until = Math.min(to, Math.max(...attempts.map(end)));
    if (until <= cursor) continue;
    const rows = db.filter((op) => op.startedAt >= cursor && op.startedAt < until);
    const host = rows.filter((op) => op.source === 'host');
    const ledger = host.filter((op) => op.label === 'ledger.allCalls');
    const providerMs = wallTime(model, cursor, until);
    steps.push({
      step: steps.length + 1,
      attempts: attempts.length,
      providerMs,
      hostMs: round(until - cursor - providerMs),
      hostStorage: storageTotals(host, cursor, until),
      pollStorage: storageTotals(
        rows.filter((op) => op.source !== 'host'),
        cursor,
        until
      ),
      allCalls: storageTotals(ledger, cursor, until),
      requestBytes: attempts[0].anatomy?.requestBytes
    });
    cursor = until;
  }
  return {
    elapsedMs: round(to - from),
    modelMs,
    hostMs: round(to - from - modelMs),
    storage: storage(db),
    storageBySource: groups(db, (op) => op.source, storage),
    storageByLabel: groups(db, (op) => op.source + '/' + op.label, storage),
    stages: stagesByName,
    observedWallMs: wall([...model, ...db, ...stages]),
    firstStepWaitMs: prepare ? round(Math.max(0, prepare.startedAt - from)) : null,
    steps,
    settlementTailMs: round(to - cursor)
  };
}

export function observeProcess() {
  const close = [];
  function bind(name) {
    const store = new AsyncLocalStorage();
    const bus = channel(name);
    bus.bindStore(store);
    close.push(() => {
      bus.unbindStore(store);
      store.disable();
    });
    return store;
  }
  function listen(name, fn) {
    const bus = channel(name);
    bus.subscribe(fn);
    close.push(() => bus.unsubscribe(fn));
  }
  const transport = bind('keeco.model.transport');
  const itemStage = bind('keeco.session.items.stage');
  const attempts = new Map();
  const byPort = new Map();
  listen('keeco.model.attempt', (attempt) => {
    attempts.set(attempt.attemptId, {
      ...attempt,
      purpose: attempt.purpose ?? 'plugin',
      callId: attempt.callId ?? attempt.logicalRequestId
    });
  });
  // Pair the two ends of the private loopback hop. No diagnostic identifiers
  // go into provider headers, request bodies, or ambient network traffic.
  listen('http.client.request.start', ({ request }) => {
    const identity = attempts.get(transport.getStore()?.attemptId);
    const socket = request.socket;
    if (!socket || request.host !== '127.0.0.1') return;
    const remember = () => {
      const port = socket.localPort;
      const previous = byPort.get(port);
      if (previous?.socket === socket) {
        previous.identity = identity;
        return;
      }
      if (!identity) return;
      const entry = { socket, identity };
      byPort.set(port, entry);
      socket.once('close', () => {
        if (byPort.get(port) === entry) byPort.delete(port);
      });
    };
    if (socket.connecting) socket.once('connect', remember);
    else remember();
  });
  return {
    attempts,
    identify(req) {
      return byPort.get(req.socket.remotePort)?.identity;
    },
    capture(db, sessionId, store) {
      const operations = [],
        timings = [],
        events = new Map();
      const original = store.getRun;
      const own = Object.hasOwn(store, 'getRun');
      // The measurement process owns this store. Keep only repository code
      // locations, never stack text, arguments or an absolute file path.
      store.getRun = function (...args) {
        const paths = getCallSites(7)
          .slice(1)
          .map((site) => {
            const file = site.scriptName.match(
              /\/(?:packages|apps)\/([a-z-]+)\/dist\/([a-z0-9/-]+)\.js$/
            );
            if (file) return file[1] + '/' + file[2] + ':' + site.lineNumber;
          })
          .filter(Boolean);
        const caller = paths.slice(0, 2).join(' via ') || 'unknown';
        const startedAt = performance.now();
        const done = () =>
          timings.push({ name: 'run.get/' + caller, startedAt, endedAt: performance.now() });
        const pending = original.apply(this, args);
        void pending.then(done, done);
        return pending;
      };
      let notify;
      const unsubscribeDb = db.observeOperations((op) => {
        const stage = itemStage.getStore();
        operations.push(stage && op.source === 'items' ? { ...op, source: stage } : op);
      });
      const unsubscribeStages = observeHarnessTimings((stage) => timings.push(stage));
      const receive = (event) => {
        if (event.sessionId !== sessionId || events.has(event.inputSeq)) return;
        events.set(event.inputSeq, event);
        timings.push({ ...event, name: 'session.settlement' });
        notify?.(event);
      };
      const unsubscribeSettlement = observeRunSettlements(receive);
      return {
        timings,
        operations,
        async wait(inputSeq, timeoutMs, pollMs, poll) {
          let timer, pending, next;
          const settled = new Promise((resolve, reject) => {
            notify = (event) => {
              if (event.inputSeq === inputSeq) resolve(event);
            };
            timer = setTimeout(() => resolve(null), timeoutMs);
            if (events.has(inputSeq)) return resolve(events.get(inputSeq));
            if (pollMs) {
              const tick = () => {
                pending = poll().then(() => {
                  if (notify) next = setTimeout(tick, pollMs);
                }, reject);
              };
              next = setTimeout(tick, pollMs);
            }
          });
          try {
            return await settled;
          } finally {
            notify = undefined;
            clearTimeout(timer);
            clearTimeout(next);
            await pending;
          }
        },
        stop() {
          if (own) store.getRun = original;
          else delete store.getRun;
          unsubscribeSettlement();
          unsubscribeDb();
          unsubscribeStages();
        }
      };
    },
    close() {
      for (const stop of close) stop();
    }
  };
}
