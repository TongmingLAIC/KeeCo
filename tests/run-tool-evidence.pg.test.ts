import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { dropTestSchema, migrateTestSchema } from './helpers/bounded-test-database.js';

it.skipIf(!existsSync('.local/test-database.yaml'))(
  'reads one scoped successful tool call with exact IDs, unambiguous aliases and honest argument encoding',
  async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw new Error('Missing database');
    const schema = `tool_evidence_${randomBytes(8).toString('hex')}`;
    const pool = createPool({ ...config.database, schema }, () => {});
    try {
      await migrateTestSchema(pool, schema);
      const store = new PgRunStore(pool);
      for (const kind of ['legacy', 'harness', 'other', 'future'])
        await pool.query(
          `INSERT INTO agent_runs(id,tenant_id,workspace_id,authority,idempotency_key,idempotency_digest,status,input,budget,usage,lease_generation,barrier,driver_state,created_at,updated_at,execution_kind)
        VALUES ($1,'t','w','test',$1,$1,'running','{}','{}','{}',1,'null','null',now(),now(),$2)`,
          [kind, kind === 'other' ? 'legacy' : kind]
        );
      const raw = '{ "text" : "字😀", "count": 9007199254740993 }';
      for (const [id, run, status, kind, alias] of [
        ['exact', 'legacy', 'succeeded', 'tool', 'provider'],
        ['duplicate-1', 'legacy', 'succeeded', 'tool', 'duplicate'],
        ['duplicate-2', 'legacy', 'succeeded', 'tool', 'duplicate'],
        ['collision', 'legacy', 'failed', 'tool', 'failed'],
        ['alias-collision', 'legacy', 'succeeded', 'tool', 'collision'],
        ['model', 'legacy', 'succeeded', 'model', 'model-provider'],
        ['pending', 'legacy', 'intended', 'tool', 'pending-provider'],
        ['foreign', 'other', 'succeeded', 'tool', 'provider'],
        ['old', 'legacy', 'succeeded', 'tool', 'old-provider']
      ]) {
        await pool.query(
          `INSERT INTO agent_calls(id,run_id,task_id,kind,status,capability_id,capability_version,input,idempotency_key,generation,side_effect,result,created_at,updated_at)
        VALUES($1,$2,'task',$3,$4,'read','1',$5,$1,1,'none',$6,now(),now())`,
          [
            id,
            run,
            kind,
            status,
            { toolCallId: alias, ...(id !== 'old' ? { rawArguments: raw } : {}) },
            { text: `${id} result 😀` }
          ]
        );
      }
      expect(await store.readToolEvidence('legacy', 'provider')).toEqual({
        callId: 'exact',
        tool: 'read',
        arguments: { content: raw, encoding: 'recorded-json' },
        result: { content: 'exact result 😀', encoding: 'text' }
      });
      expect(await store.readToolEvidence('legacy', 'exact')).toEqual(
        await store.readToolEvidence('legacy', 'provider')
      );
      await expect(store.readToolEvidence('legacy', 'duplicate')).rejects.toThrow(
        'tool_result_ambiguous'
      );
      for (const id of ['foreign', 'collision', 'model', 'pending', 'missing'])
        expect(await store.readToolEvidence('legacy', id)).toBeNull();
      expect((await store.readToolEvidence('legacy', 'old'))!.arguments).toBeNull();
      expect(await store.readToolEvidence('missing', 'exact')).toBeNull();
      expect(await store.readToolEvidence('future', 'exact')).toBeNull();
      for (const [id, state, outcome, kind] of [
        ['tool:native', 'completed', 'succeeded', 'tool'],
        ['tool:failed', 'completed', 'failed', 'tool'],
        ['tool:unknown', 'external-unknown', 'succeeded', 'tool'],
        ['tool:model', 'completed', 'succeeded', 'model'],
        ['tool:old-native', 'completed', 'succeeded', 'tool'],
        ['collision', 'completed', 'failed', 'tool'],
        ['tool:collision', 'completed', 'succeeded', 'tool']
      ])
        await pool.query(
          `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,dispatch_state,kind,intent_recorded_at,receipt_recorded_at,intent,receipt)
      VALUES('harness',$1,$1,'read',$2,$3,now(),now(),$4,$5)`,
          [
            id,
            state,
            kind,
            id === 'tool:old-native' ? null : { arguments: { text: 'native 😀' } },
            { outcome, result: { value: { body: 'native result' } } }
          ]
        );
      const native = await store.readToolEvidence('harness', 'native');
      expect(native).toEqual({
        callId: 'tool:native',
        tool: 'read',
        arguments: { content: JSON.stringify({ text: 'native 😀' }), encoding: 'stored-json' },
        result: { content: JSON.stringify({ body: 'native result' }), encoding: 'stored-json' }
      });
      expect(await new PgRunStore(pool).readToolEvidence('harness', 'tool:native')).toEqual(native);
      for (const id of ['failed', 'unknown', 'model', 'collision', 'exact'])
        expect(await store.readToolEvidence('harness', id)).toBeNull();
      expect((await store.readToolEvidence('harness', 'old-native'))!.arguments).toBeNull();
      await pool.query(
        `UPDATE agent_call_correlations SET receipt=$1 WHERE run_id='harness' AND call_id='tool:failed'`,
        [
          {
            outcome: 'failed',
            result: {
              isError: true,
              content: [
                { type: 'text', text: 'Error: ' },
                { type: 'text', text: 'revoked' }
              ],
              error: { message: 'revoked' }
            }
          }
        ]
      );
      expect(await store.readNativeToolFailure('harness', 'failed')).toEqual({
        callId: 'tool:failed',
        tool: 'read',
        arguments: { content: JSON.stringify({ text: 'native 😀' }), encoding: 'stored-json' },
        result: { content: 'Error: revoked', encoding: 'text' }
      });
      for (const id of ['native', 'unknown', 'model', 'collision', 'exact'])
        expect(await store.readNativeToolFailure('harness', id)).toBeNull();
      expect(await store.readNativeToolFailure('legacy', 'failed')).toBeNull();
      // Only the trusted discovery operation may carry schema visibility across a question.
      const recordDiscovery = async (
        callId: string,
        intent: object,
        isError = false,
        source = 'tools.load',
        extra = {}
      ) => {
        await pool.query(
          `INSERT INTO agent_call_correlations(run_id,call_id,attempt_id,provider_or_tool,kind,dispatch_state,intent,receipt,receipt_recorded_at)
           VALUES ('harness',$1,$1,$4,'tool','completed',$2,$3,now())`,
          [
            callId,
            intent,
            {
              outcome: 'succeeded',
              toolResultVersion: 'native-tool-result-v1',
              result: {
                isError,
                value: { toolDiscovery: 'catalog-v2', loadedTools: [callId], ...extra }
              }
            },
            source
          ]
        );
      };
      const pin = { executionPin: { capability: 'tools.load' } };
      await recordDiscovery('read', pin);
      await recordDiscovery('refusal', { ...pin, notDispatched: true });
      await recordDiscovery('forged', { executionPin: { capability: 'another.plugin' } });
      await recordDiscovery('error', pin, true);
      const search = {
        executionPin: { capability: 'mcp.search' },
        arguments: { query: 'test' },
        sideEffect: 'none'
      };
      const listing = {
        items: [
          {
            kind: 'mcp',
            id: 'test',
            status: 'ready',
            use: { tool: 'tools.load', names: ['test.read'] }
          }
        ],
        unavailableSources: [],
        hasMore: false
      };
      await recordDiscovery('test.read', search, false, 'mcp.search', listing);
      await recordDiscovery('mismatch', search, false, 'plugins.search', listing);
      await recordDiscovery('unlisted', search, false, 'mcp.search', listing);
      await recordDiscovery('no-listing', search, false, 'mcp.search');
      await recordDiscovery(
        'bad-pin',
        { ...search, executionPin: { ...search.executionPin, operation: 'write' } },
        false,
        'mcp.search',
        listing
      );
      expect(await store.listNativeDiscoveredTools('harness')).toEqual(['test.read', 'read']);
      expect(await store.listNativeDiscoveredTools('future')).toEqual([]);
      // A legacy successful row cannot impersonate a native receipt in a bridged Run.
      await pool.query("UPDATE agent_calls SET run_id='harness' WHERE id='exact'");
      expect(await store.readToolEvidence('harness', 'exact')).toBeNull();
    } finally {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  }
);
