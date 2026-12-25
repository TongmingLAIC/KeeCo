// Run `npm run build:server` first to compile the API route imported below.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteSessionStore,
  SessionEventReader,
  SessionItemProjection,
  SessionPreviewHub
} from '@keeco/session';
import { registerSessionEventRoutes } from '../apps/api/dist/session-events.js';

const roundCounts = [10, 50, 100, 500];
const pageSize = 40;
const repeatedReads = 5;
const scope = { tenantId: 'history-benchmark' };
const actor = { ...scope, userId: 'session-owner' };
const start = Date.UTC(2026, 0, 1);
const longReply = '## Findings\n\n- Check the source and summarize the result.\n\n'.repeat(80);

async function seedSession(store, rounds) {
  const sessionId = newEntityId();
  await store.createSession({
    ...scope,
    sessionId,
    workspaceId: 'isolated',
    ownerType: 'human',
    ownerId: actor.userId,
    title: `History benchmark (${rounds} rounds)`,
    now: new Date(start)
  });
  let itemCount = 0;
  for (let inputSeq = 1; inputSeq <= rounds; inputSeq++) {
    const row = (part, type, payload) => {
      const itemId = `${inputSeq}:${part}`;
      return {
        eventId: itemId,
        itemId,
        type,
        audience: 'members',
        actor: { type: 'human', id: actor.userId },
        source: { kind: 'session', id: sessionId, eventId: itemId },
        occurredAt: new Date(start + itemCount++ * 1000),
        payload: { inputSeq, ...payload }
      };
    };
    const steps = inputSeq % 10 === 0 ? 64 : 4;
    await store.appendEvents(scope, sessionId, [
      row('input', 'history.user_message', { text: `Review report ${inputSeq}.` }),
      ...Array.from({ length: steps }, (_, index) =>
        row(`tool:${index}`, 'call.updated', {
          kind: 'tool',
          status: 'succeeded',
          tool: 'read_report',
          detail: `Read section ${index + 1}`
        })
      ),
      row('reply', 'history.agent_message', {
        text: steps === 64 ? longReply : `Completed review ${inputSeq}.`
      })
    ]);
  }
  return { sessionId, itemCount };
}

function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95), max: sorted.at(-1) };
}

function summarize(samples) {
  const stageSamples = new Map();
  for (const { stagesMs } of samples) {
    for (const [name, duration] of Object.entries(stagesMs)) {
      if (!stageSamples.has(name)) stageSamples.set(name, []);
      stageSamples.get(name).push(duration);
    }
  }
  return {
    requestMs: distribution(samples.map((sample) => sample.requestMs)),
    routeMs: distribution(samples.map((sample) => sample.routeMs)),
    stagesMs: Object.fromEntries(
      [...stageSamples].map(([name, values]) => [name, distribution(values)])
    )
  };
}

async function measureHistory(database, rounds) {
  const store = await openSqliteSessionStore(database);
  const { sessionId, itemCount } = await seedSession(store, rounds);
  let routeMetric;
  const stream = new Writable({
    write(chunk, _encoding, done) {
      const entry = JSON.parse(chunk.toString());
      if (entry.metric === 'session.items.read') routeMetric = entry;
      done();
    }
  });
  const app = Fastify({ logger: { stream, level: 'info' } });
  try {
    registerSessionEventRoutes(app, {
      application: { withPermissions: (_actor, _required, action) => action() },
      resolveActor: () => actor,
      store,
      reader: new SessionEventReader({ store }),
      projection: new SessionItemProjection({ store }),
      hub: new SessionPreviewHub()
    });
    await app.ready();
    const url = `/api/v1/sessions/${sessionId}/items?conversation=1&roundBoundary=1&limit=${pageSize}`;
    const read = async (before, history = false) => {
      routeMetric = undefined;
      const at = performance.now();
      const response = await app.inject(`${url}&before=${before}${history ? '&history=1' : ''}`);
      const requestMs = Number((performance.now() - at).toFixed(3));
      assert.equal(response.statusCode, 200, response.body);
      assert.ok(routeMetric?.stages.page !== undefined, 'Missing session.items.read page timing');
      const page = response.json();
      assert.ok(!page.truncated && page.items.length, 'Expected a complete nonempty history page');
      return {
        page,
        timing: { requestMs, routeMs: routeMetric.elapsedMs, stagesMs: routeMetric.stages }
      };
    };

    const first = await read(Number.MAX_SAFE_INTEGER);
    assert.equal(first.page.items.at(-1).itemId, `${rounds}:reply`);
    const repeated = [];
    for (let i = 0; i < repeatedReads; i++) {
      const { page, timing } = await read(Number.MAX_SAFE_INTEGER);
      assert.deepEqual(page.items, first.page.items);
      repeated.push(timing);
    }

    const older = [];
    const seen = new Set(first.page.items.map((item) => item.itemId));
    assert.equal(seen.size, first.page.items.length, 'Duplicate item on first page');
    let page = first.page;
    while (page.hasMore) {
      const before = page.before;
      assert.ok(Number.isSafeInteger(before) && before > 0, 'Missing or invalid older cursor');
      const result = await read(before, true);
      page = result.page;
      assert.ok(!page.hasMore || page.before < before, 'Older cursor did not advance');
      for (const { itemId } of page.items) {
        assert.ok(!seen.has(itemId), `Duplicate history item ${itemId}`);
        seen.add(itemId);
      }
      older.push(result.timing);
    }
    assert.equal(seen.size, itemCount, 'History pagination lost items');
    assert.ok(older.length > 0, 'Fixture did not exercise older history');
    return {
      rounds,
      itemCount,
      firstRead: first.timing,
      repeatedReads: summarize(repeated),
      historyPagination: summarize(older)
    };
  } finally {
    await app.close();
  }
}

const directory = await mkdtemp(join(tmpdir(), 'keeco-session-history-bench-'));
try {
  const cases = [];
  for (const rounds of roundCounts) {
    const database = await SqliteDatabase.open(join(directory, `${rounds}.sqlite`));
    try {
      cases.push(await measureHistory(database, rounds));
    } finally {
      await database.close();
    }
  }
  process.stdout.write(
    `${JSON.stringify(
      { node: process.version, platform: process.platform, arch: process.arch, pageSize, cases },
      null,
      2
    )}\n`
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
