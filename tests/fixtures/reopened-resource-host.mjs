// Isolated restart probe. No daily config, default storage, provider or model.
import { text } from 'node:stream/consumers';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema } from '@keeco/config';
import { NativeAgentTools } from '@keeco/execution-plane';
import { PgMirroringSessionLedgerQueries, SqliteRunStore } from '@keeco/agent-runtime';
import { createPool } from '@keeco/storage';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import { buildApp } from '../../apps/api/dist/app.js';
import { startPersonalLocal } from '../../apps/api/dist/local-entry.js';

const input = JSON.parse(await text(process.stdin));
let app, target, store, close;
try {
  if (input.desktop) {
    const { root, key } = input.desktop;
    if (!resolve(root).startsWith(join(tmpdir(), 'keeco-files-declarations-')))
      throw Error('Test data root required');
    const config = configSchema.parse({
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_declarations'
      },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      logging: { level: 'silent' }
    });
    const register = NativeAgentTools.prototype.registerCapabilities;
    const targets = new Set();
    NativeAgentTools.prototype.registerCapabilities = function (...args) {
      targets.add(this);
      return register.apply(this, args);
    };
    let host;
    try {
      host = await startPersonalLocal(config, {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key: Buffer.from(key, 'base64') }),
          historical: async () => null,
          close: async () => {}
        }
      });
    } finally {
      NativeAgentTools.prototype.registerCapabilities = register;
    }
    close = () => host.close();
    if (targets.size !== 1 || (await host.owners.current())?.ownerId !== input.ownerId)
      throw Error('Test host owner mismatch');
    [target] = targets;
    const db = host.runtime.context.sqliteDatabase;
    store = await SqliteRunStore.open(db, { sessions: new PgMirroringSessionLedgerQueries(db) });
    app = host.app;
  } else {
    if (!/^management_credentials_[a-f0-9]+$/.test(input.config.database?.schema))
      throw Error('Test schema required');
    const host = await buildApp(configSchema.parse(input.config));
    close = () => host.app.close();
    target = host.runtime.context.nativeAgentTools.target;
    store = host.runStore;
    app = host.app;
  }
  const run = await store.getRun(input.runId);
  if (!run?.binding) throw Error('Original binding missing');
  const recovered = [];
  if (input.recoverCalls) {
    if (input.desktop) throw Error('Expected isolated PostgreSQL');
    const pool = createPool(input.config.database, () => {}, input.config.runtime.authority);
    try {
      const ledger = new PgRunLedgerPort(pool, { canCommitResource });
      const claim = await ledger.claimQueuedRun(input.ownership, { leaseMs: 300000 });
      if (!claim.claimed) throw Error('Recovery claim refused');
      const holder = await ledger.resolveRunForSession(input.ownership.runtimeSessionId);
      if (holder.writerFence === input.ownership.writerFence) throw Error('Stale recovery fence');
      for (const callId of input.recoverCalls) {
        const [record] = await ledger.loadCorrelations(run.id, [callId]);
        const replay = await ledger.beginDispatch({
          ownership: holder,
          callId,
          attemptId: record.attemptId,
          kind: 'tool',
          providerOrTool: record.providerOrTool,
          intent: record.intent,
          replayOnly: true
        });
        if (replay.state !== 'completed') throw Error('Original result missing');
        recovered.push(replay.receipt);
      }
    } finally {
      await pool.end();
    }
  }
  const statuses = [];
  for (const url of input.urls)
    statuses.push((await app.inject({ url, headers: input.headers })).statusCode);
  const reads = [];
  for (const call of input.calls) {
    try {
      const result = await target.invokeTool(call.capability, call.args, run, undefined, {
        callId: call.callId,
        native: call.native
      });
      reads.push({ ok: true, text: JSON.stringify(result) });
    } catch {
      reads.push({ ok: false });
    }
  }
  process.stdout.write(
    'resource-probe:' +
      JSON.stringify({
        pid: process.pid,
        digest: run.binding.closureDigest,
        statuses,
        reads,
        recovered
      }) +
      '\n'
  );
} finally {
  await close?.();
}
