import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import {
  AgentRunService,
  PgRunStore,
  LocalTrustedTarget,
  EchoModelAdapter
} from '@keeco/agent-runtime';
import { migrateTestSchema } from './helpers/bounded-test-database.js';

const databaseConfig = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
describe.skipIf(!existsSync(databaseConfig))('CR01 independent process crash recovery', () => {
  it.each([true, false])(
    'SIGKILL with second input queued, durable splice=%s; only second work resumes',
    async (persistSplice) => {
      const config = await loadConfig(databaseConfig);
      if (!config.database) throw new Error('PostgreSQL required');
      const database = { ...config.database, schema: `cr01_${randomBytes(8).toString('hex')}` };
      const pool = createPool(database, () => {});
      const children: ChildProcess[] = [];
      const messages = new Map<ChildProcess, Record<string, unknown>[]>();
      const child = () => {
        const child = fork(resolve('tests/fixtures/runtime-cr-repairs/input-worker.mjs'), [], {
          execArgv: ['--import', 'tsx'],
          stdio: ['ignore', 'pipe', 'pipe', 'ipc']
        });
        children.push(child);
        messages.set(child, []);
        child.on('message', (message) =>
          messages.get(child)!.push(message as Record<string, unknown>)
        );
        return child;
      };
      const wait = async (child: ChildProcess, type: string, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const list = messages.get(child)!;
          const failed = list.find((item) => item['type'] === 'failed');
          if (failed) throw new Error(String(failed['message']));
          if (list.some((item) => item['type'] === type)) return;
          if (child.exitCode !== null) throw new Error(`child exited before ${type}`);
          await new Promise((done) => setTimeout(done, 10));
        }
        throw new Error(`child timed out before ${type}`);
      };
      try {
        await migrateTestSchema(pool, database.schema);
        const service = new AgentRunService({
          store: new PgRunStore(pool),
          targets: [new LocalTrustedTarget(new EchoModelAdapter(), [])],
          authority: 'fixture',
          scope: { tenantId: 't', workspaceId: 'w' },
          defaultExecutionKind: () => 'harness'
        });
        const submitted = await service.submit({
          idempotencyKey: 'input-crash',
          prompt: 'input crash'
        });
        if (submitted.outcome !== 'created') throw new Error('submission refused');
        const runId = submitted.run.id;
        const a = child();
        await wait(a, 'ready', 15000);
        a.send({ database, runId, persistSplice, resume: false });
        await wait(a, 'queued');
        expect(messages.get(a)!.filter((item) => item['type'] === 'model')).toHaveLength(1);
        const before = (
          await pool.query(
            'SELECT input_id,processed_at,session_event_seq FROM agent_run_inputs ORDER BY input_seq'
          )
        ).rows;
        expect(before[0]?.processed_at).not.toBeNull();
        expect(before[1]?.processed_at).toBeNull();
        expect(before[1]?.session_event_seq !== null).toBe(persistSplice);
        const exited = new Promise<void>((done) => a.once('exit', () => done()));
        a.kill('SIGKILL');
        await exited;
        // Dead holder's actual lease expires before a new process can claim.
        await new Promise((done) => setTimeout(done, 1100));
        const b = child();
        await wait(b, 'ready', 15000);
        b.send({ database, runId, resume: true });
        await wait(b, 'recovered');
        if (b.exitCode === null) await new Promise<void>((done) => b.once('exit', () => done()));
        expect(a.pid).not.toBe(b.pid);
        const calls = messages.get(b)!.filter((item) => item['type'] === 'model');
        expect(calls).toHaveLength(1);
        expect(calls[0]?.['prompt']).toContain('second input');
        expect(
          (
            await pool.query(
              'SELECT count(*)::int AS count FROM agent_run_inputs WHERE processed_at IS NOT NULL AND processed_event_seq IS NOT NULL'
            )
          ).rows
        ).toEqual([{ count: 2 }]);
        expect(
          (
            await pool.query(
              `SELECT count(*)::int AS count FROM agent_session_events WHERE event->>'type' = 'user/message'`
            )
          ).rows
        ).toEqual([{ count: 2 }]);
      } finally {
        for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
        await pool.query(`DROP SCHEMA IF EXISTS "${database.schema}" CASCADE`);
        await pool.end();
      }
    },
    30000
  );
});
