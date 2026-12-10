import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, copyFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { PgRunStore } from '@keeco/agent-runtime';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

describe.skipIf(!existsSync('.local/test-database.yaml'))(
  'CR05 real upgrade of legacy processing markers',
  () => {
    it('preserves audit identity but confirms only the completed durable turn, not delivery, receipt alone or unknown effect', async () => {
      const config = await loadConfig('.local/test-database.yaml');
      if (!config.database) throw new Error('PG required');
      const schema = 'input_upgrade_' + randomBytes(8).toString('hex');
      const pool = createPool({ ...config.database, schema }, () => {});
      const directory = await mkdtemp(join(tmpdir(), 'keeco-input-upgrade-'));
      try {
        for (const file of await readdir('migrations'))
          if (/^\d{4}.*\.sql$/.test(file) && file.slice(0, 4) <= '0160')
            await copyFile(resolve('migrations', file), join(directory, file));
        await migrate(pool, directory, schema);
        const ledger = new PgRunLedgerPort(pool);
        for (const kind of ['missing', 'received', 'completed', 'unknown']) {
          const runId = 'run-' + kind,
            sessionId = 'session-' + kind;
          await pool.query(
            `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at)
          VALUES ($1,'t','w','fixture',$1,$1,'pending','{}','{}','{}',0,'{}','{}',now(),now())`,
            [runId]
          );
          // Seed an old writer directly: the current claim API correctly requires
          // execution ownership columns that did not exist before this upgrade.
          const claim = { fence: `fixture-fence-${kind}` };
          await pool.query(`UPDATE agent_runs SET status='running' WHERE id=$1`, [runId]);
          await pool.query(
            `INSERT INTO agent_session_mappings
            (tenant_id,conversation_id,run_id,runtime_session_id,publication_id,generation_id,
             writer_fence,lease_expires_at,created_at,updated_at)
            VALUES ('t','c',$1,$2,'p','g',$3,now()+interval '1 hour',now(),now())`,
            [runId, sessionId, claim.fence]
          );
          // Seed the actual pre-0161 schema. The current writer also requires
          // later columns (for example delivery_boundary from 0189), which
          // must not exist until this test performs the real upgrade below.
          await pool.query(
            `INSERT INTO agent_run_inputs (run_id,input_id,role,content,input_seq)
             VALUES ($1,$2,'user',$2,1)`,
            [runId, kind]
          );
          await pool.query(
            `INSERT INTO agent_session_logs(runtime_session_id,tenant_id,run_id,publication_id,writer_fence,header,inherited_event_count,event_count,revision)
          VALUES ($1,'t',$2,'p',$3,'{}',0,0,0)`,
            [sessionId, runId, claim.fence]
          );
          if (kind !== 'missing') {
            const user = { id: kind, source: { kind: 'user', inputId: kind }, content: [] };
            const events = [
              { type: 'user/message', data: user },
              ...(kind === 'completed' || kind === 'unknown'
                ? [
                    {
                      type: 'agent/inbox/spliced',
                      data: { target: 'next-turn', start: 0, inserted: [user] }
                    },
                    { type: 'turn/start', data: { turn: 1 } },
                    {
                      type: 'agent/inbox/spliced',
                      data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }
                    },
                    {
                      type: 'turn/end',
                      data: {
                        turn: 1,
                        reason: { kind: kind === 'completed' ? 'completed' : 'interrupted' }
                      }
                    }
                  ]
                : [])
            ];
            for (const [seq, event] of events.entries())
              await pool.query(
                'INSERT INTO agent_session_events(runtime_session_id,seq,event) VALUES ($1,$2,$3::jsonb)',
                [sessionId, seq, JSON.stringify({ ...event, seq, time: Date.now() })]
              );
            await pool.query(
              'UPDATE agent_session_logs SET event_count=$2 WHERE runtime_session_id=$1',
              [sessionId, events.length]
            );
            await pool.query(
              'UPDATE agent_run_inputs SET session_event_seq=0,accepted_at=now() WHERE run_id=$1',
              [runId]
            );
          }
          await pool.query(
            'UPDATE agent_run_inputs SET delivered_at=now(),processed_at=now() WHERE run_id=$1',
            [runId]
          );
          // A historical receipt or unknown effect is not a completed-input proof.
          if (kind === 'received' || kind === 'unknown')
            await pool.query(
              `INSERT INTO agent_call_correlations
          (runtime_call_id,call_id,run_id,attempt_id,kind,provider_or_tool,dispatch_state,receipt)
          VALUES ($1,$1,$2,$1,'tool','fixture',$3,$4::jsonb)`,
              [
                'call-' + kind,
                runId,
                kind === 'unknown' ? 'external-unknown' : 'completed',
                JSON.stringify({ outcome: kind === 'unknown' ? 'unknown' : 'succeeded' })
              ]
            );
        }
        await migrateTestSchema(pool, schema);
        await pool.query("UPDATE agent_runs SET execution_kind='harness'");
        const working = new PgRunStore(pool);
        expect(
          (await pool.query('SELECT input_id FROM agent_run_inputs WHERE processed_at IS NOT NULL'))
            .rows
        ).toEqual([]);
        expect(
          (
            await pool.query(
              'SELECT count(*)::int AS count FROM agent_run_inputs WHERE legacy_processed_at IS NOT NULL'
            )
          ).rows
        ).toEqual([{ count: 4 }]);
        for (const kind of ['missing', 'received', 'completed', 'unknown']) {
          const before = (await working.getWorkingSnapshot('run-' + kind))!;
          expect(before.inputAdoption).toMatchObject({
            coverage: 'native-recorded',
            adopted: [],
            pending: [{ inputId: kind, text: kind }],
            processingReceipts: []
          });
          const ownership = await ledger.resolveRunForSession('session-' + kind);
          if (!ownership) throw new Error('mapping missing');
          expect((await ledger.loadRunInputs('run-' + kind))[0]?.recoveryRequired).toBe(true);
          expect(
            await ledger.acknowledgeInputProcessed({
              runId: 'run-' + kind,
              runtimeSessionId: 'session-' + kind,
              inputId: kind,
              writerFence: ownership.writerFence
            })
          ).toBe(kind === 'completed');
          const after = (await working.getWorkingSnapshot('run-' + kind))!;
          expect(after.inputAdoption.adopted).toEqual(
            kind === 'completed' ? [{ inputId: kind, text: kind }] : []
          );
          expect(after.inputAdoption.pending).toEqual(
            kind === 'completed' ? [] : [{ inputId: kind, text: kind }]
          );
          expect(after.inputAdoption.processingReceipts).toEqual(
            kind === 'completed'
              ? [{ inputId: kind, sessionEventSeq: 0, processedEventSeq: 4 }]
              : []
          );
          expect((await working.getWorkingQuery('run-' + kind))?.inputAdoption).toEqual(
            after.inputAdoption
          );
        }
        expect(
          (
            await pool.query(
              'SELECT input_id,processed_event_seq FROM agent_run_inputs WHERE processed_at IS NOT NULL'
            )
          ).rows
        ).toEqual([{ input_id: 'completed', processed_event_seq: 4 }]);
      } finally {
        await dropTestSchema(pool, schema);
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }, 30000);
  }
);
