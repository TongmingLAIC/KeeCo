import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { sqliteEngine } from '@keeco/storage/driver';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';
import { readMonitorModels } from '../apps/api/src/storage/monitor-model.js';

const actor = { tenantId: 'tenant', userId: 'user' };
const scope = { attemptRuns: new Map([['one', 'run']]), includeUsage: true };
const startedAt = '2026-01-01T00:00:00.000Z';

it.each(['desktop', 'web'])(
  'selects only authorized attempts and measured gateway fields on %s',
  async (host) => {
    const db = new DatabaseSync(':memory:');
    const driver = MobileSqliteDriver.open(new NodeSqliteBinding(':memory:', db));
    const engine = sqliteEngine(driver);
    const desktop = host === 'desktop';
    const principal = desktop ? { ...actor, ownerId: 'owner' } : { ...actor, accountId: 'account' };
    try {
      db.exec(`CREATE TABLE usage_events(request_id TEXT,tenant_id TEXT,subject_user_id TEXT,account_id TEXT,
      logical_request_id TEXT,prompt_tokens INT,completion_tokens INT,usage_detail TEXT,protocol TEXT,error_code TEXT,
      cost_decimal TEXT,cost_micros INT,currency TEXT);
      CREATE TABLE data_model_traces(request_id TEXT,record TEXT);
      CREATE TABLE request_traces(request_id TEXT,tenant_id TEXT,user_id TEXT,model_name TEXT,upstream_model TEXT,status TEXT,created_at TEXT,
        latency_ms INT,first_chunk_latency_ms INT,error_reason TEXT,request_snapshot TEXT,response_snapshot TEXT,
        prompt_tokens INT,completion_tokens INT);
      CREATE TABLE trace_archive_ledger(request_id TEXT,tenant_id TEXT,user_id TEXT,status TEXT,created_at TEXT,
        latency_ms INT,logical_request_id TEXT,prompt_tokens INT,completion_tokens INT,source TEXT);`);
      const requestSummary = {
        logicalRequestId: 'attempt:one',
        invocation: { runId: 'run', attemptId: 'one' }
      };
      const responseSummary = {
        timing: { firstReasoningLatencyMs: 3, firstTextLatencyMs: 6, firstToolCallLatencyMs: 12 },
        usageReported: true,
        private: 'private value'
      };
      const base = {
        ...actor,
        platformModel: 'example',
        upstreamModel: 'example-v1',
        status: 'truncated',
        startedAt,
        latencyMs: 14,
        firstChunkLatencyMs: 3,
        errorReason: 'provider_truncated',
        errorMessage: 'private value',
        requestSummary,
        responseSummary,
        promptTokens: 80,
        completionTokens: 4
      };
      function trace(requestId: string, overrides: Record<string, unknown> = {}) {
        const record = { ...base, requestId, ...overrides };
        if (desktop)
          db.prepare('INSERT INTO data_model_traces VALUES(?,?)').run(
            requestId,
            JSON.stringify(record)
          );
        else
          db.prepare('INSERT INTO request_traces VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
            requestId,
            record.tenantId,
            record.userId,
            record.platformModel,
            record.upstreamModel,
            record.status,
            record.startedAt,
            record.latencyMs,
            record.firstChunkLatencyMs,
            record.errorReason,
            JSON.stringify(record.requestSummary),
            JSON.stringify(record.responseSummary),
            record.promptTokens,
            record.completionTokens
          );
      }
      trace('first');
      trace('recovered', {
        upstreamModel: 'example-v2',
        requestSummary: { logicalRequestId: 'attempt:one:recovery:1' },
        status: 'succeeded',
        errorReason: null
      });
      trace('retry', {
        upstreamModel: null,
        requestSummary: { logicalRequestId: 'attempt:one:recovery:2' },
        firstChunkLatencyMs: 0,
        status: 'started',
        responseSummary: {},
        errorReason: null
      });
      trace('bad-run', { requestSummary: { ...requestSummary, runId: 'foreign' } });
      trace('bad-attempt', { requestSummary: { logicalRequestId: 'attempt:one:recovery:01' } });
      trace('bad-user', { userId: 'other' });
      trace('bad-tenant', { tenantId: 'other' });
      trace('count', { requestSummary: { ...requestSummary, operation: 'count_tokens' } });
      db.prepare(
        `INSERT INTO usage_events VALUES
          ('first','tenant','user',?,'attempt:one',80,4,?,'openai.chat',NULL,'0.123456789012',123457,'CNY'),
          ('recovered','tenant','user',?,'attempt:one:recovery:1',80,4,NULL,'openai.chat',NULL,NULL,3,'USD')`
      ).run(
        desktop ? null : 'account',
        JSON.stringify({ cacheReadTokens: 42, implicitCacheHitTokens: 42 }),
        desktop ? null : 'account'
      );
      const result = (await readMonitorModels(engine, principal, scope)).get('one')!;
      expect(result).toHaveLength(3);
      expect(result[0]).toMatchObject({
        requestId: 'first',
        model: 'example-v1',
        status: 'truncated',
        firstChunkMs: 3,
        firstReasoningMs: 3,
        firstTextMs: 6,
        firstToolMs: 12,
        elapsedMs: 14,
        inputTokens: 80,
        outputTokens: 4,
        cachedTokens: 42,
        costs: [{ currency: 'CNY', costDecimal: '0.123456789012' }],
        errorCode: 'provider_truncated'
      });
      expect(result[1]).toMatchObject({
        requestId: 'recovered',
        model: 'example-v2',
        recovery: true,
        costs: [{ currency: 'USD', costDecimal: '0.000003000000' }]
      });
      expect(result[2]).toEqual({
        requestId: 'retry',
        startedAt,
        status: 'started',
        model: 'example',
        recovery: true
      });
      expect(JSON.stringify(result)).not.toContain('private value');
      db.exec('UPDATE usage_events SET cost_decimal=NULL,cost_micros=NULL');
      expect((await readMonitorModels(engine, principal, scope)).get('one')![0]).not.toHaveProperty(
        'costs'
      );
      db.exec("UPDATE usage_events SET account_id='different',cost_micros=42");
      const foreign = (await readMonitorModels(engine, principal, scope)).get('one')!;
      expect(foreign[0]).not.toHaveProperty('cachedTokens');
      expect(foreign[0]).not.toHaveProperty('costs');
      db.exec('DROP TABLE usage_events');
      const safe = (
        await readMonitorModels(engine, principal, { ...scope, includeUsage: false })
      ).get('one')!;
      expect(JSON.stringify(safe)).not.toContain('Tokens');
      expect(safe[0]).not.toHaveProperty('costs');
      expect(safe[0]?.model).toBe('example-v1');
      expect(safe[0]?.firstTextMs).toBe(6);
    } finally {
      await driver.close();
    }
  }
);
