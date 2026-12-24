import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { RunRecord } from '@keeco/agent-runtime';
import { createLedgerRunFactsPort } from '@keeco/execution-plane/portable';

import {
  mobileRunLedgerCapabilities,
  openMobileRunLedger
} from '../apps/mobile/host/run-ledger.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

/**
 * M2 device-local Run ledger adaptation (A05 host side).
 *
 * Asserts only what the seam owns: the same agent-runtime schema is applied on
 * a mobile host, the sessions hook runs after it, the port shape is enforced,
 * reopening is idempotent, and the capability statement stays narrower than the
 * desktop runtime. Sources only — nothing here runs during development.
 */

async function openMobileDriver(database: DatabaseSync, path: string) {
  return MobileSqliteDriver.open(new NodeSqliteBinding(path, database));
}

async function withDriver(
  work: (context: { readonly driver: SqliteDriverPort; readonly path: string }) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-mobile-ledger-'));
  const path = join(directory, 'keeco.sqlite3');
  const database = new DatabaseSync(path);
  const driver = await openMobileDriver(database, path);
  try {
    await work({ driver, path });
  } finally {
    try {
      await driver.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

describe('data: mobile run ledger adaptation', () => {
  it('splits long iOS reads at the native result bound without dropping later receipts', async () => {
    const binding = new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'));
    const execute = binding.execute.bind(binding);
    let refused = 0;
    binding.execute = (sql, params) => {
      const result = execute(sql, params);
      const bytes = result.rows.reduce((sum, row) => sum + String(row.intent ?? '').length, 0);
      if (bytes > 16 * 1024 * 1024) {
        refused++;
        // JavaScriptCore throws the native token before the JS driver can count bytes.
        throw 'keeco_host: sqlite_result_too_large: result byte bound exceeded at column 11';
      }
      return result;
    };
    const driver = MobileSqliteDriver.open(binding);
    try {
      const { ledger } = await openMobileRunLedger(driver, { prepareSessions: async () => {} });
      await driver.query(
        `WITH RECURSIVE calls(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM calls WHERE n<46)
         INSERT INTO agent_call_correlations
           (run_id,call_id,attempt_id,kind,provider_or_tool,dispatch_state,intent_recorded_at,intent,receipt)
         SELECT 'run','call-'||n,'attempt',CASE WHEN n%2 THEN 'model' ELSE 'tool' END,
           CASE WHEN n%2 THEN 'provider' ELSE 'office.use' END,'completed',
           printf('2026-12-01T00:00:%02dZ',n),
           CASE WHEN n%2 THEN json_set(?,'$.request.purpose',CASE WHEN n=45 THEN 'tool-review' END)
             ELSE '{"arguments":{}}' END,'{"outcome":"succeeded"}' FROM calls`,
        [JSON.stringify({ request: { messages: [{ content: 'x'.repeat(740 * 1024) }] } })]
      );
      const calls = await ledger.loadCorrelations('run');
      expect(refused).toBe(1);
      expect(calls).toHaveLength(46);
      expect(calls.at(-1)).toMatchObject({
        callId: 'call-46',
        providerOrTool: 'office.use',
        receipt: { outcome: 'succeeded' }
      });
      const facts = await createLedgerRunFactsPort({
        ledger,
        runs: {
          getRun: async () => ({ id: 'run', tenantId: 'tenant', input: {} }) as RunRecord,
          listCalls: async () => []
        }
      }).getRun('tenant', 'run');
      expect(refused).toBe(1);
      expect(facts?.nativeCalls?.map((call) => call.callId)).toEqual(
        calls.map((call) => call.callId)
      );
      expect(facts?.nativeCalls?.[44]?.requestPurpose).toBe('tool-review');
      expect(facts?.nativeCalls?.some((call) => call.modelInput)).toBe(false);
      expect(facts?.nativeCalls?.at(-1)).toEqual(calls.at(-1));
    } finally {
      await driver.close();
    }
  });

  it('applies the agent-runtime schema, then prepares sessions, then wires both ports', async () => {
    await withDriver(async ({ driver }) => {
      const order: string[] = [];
      const ports = await openMobileRunLedger(driver, {
        prepareSessions: async ({ database }) => {
          const tables = await database.query(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
          );
          const names = tables.rows.map((row) => String(row['name']));
          order.push('sessions');
          // The run tables must already exist: session stores borrow them.
          expect(names).toContain('agent_runs');
          expect(names).toContain('agent_run_events');
        }
      });
      expect(order).toEqual(['sessions']);
      expect(ports.store).toBeDefined();
      expect(ports.ledger).toBeDefined();
      expect(ports.approvals).toBeDefined();
      // An empty durable ledger answers honestly instead of inventing a Run.
      expect(await ports.store.getRun('missing-run')).toBeNull();
    });
  });

  it('is idempotent across a reopen of the same owner file', async () => {
    await withDriver(async ({ driver }) => {
      let prepared = 0;
      const prepareSessions = async () => {
        prepared += 1;
      };
      await openMobileRunLedger(driver, { prepareSessions });
      await openMobileRunLedger(driver, { prepareSessions });
      // The migration is re-run idempotently; the host hook is the host's call.
      expect(prepared).toBe(2);
    });
  });

  it('refuses a driver that does not carry the frozen port surface', async () => {
    let caught: unknown;
    try {
      await openMobileRunLedger({} as SqliteDriverPort, { prepareSessions: async () => {} });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'sqlite_driver_shape' });
  });

  it('refuses to open without the sessions hook instead of guessing the schema', async () => {
    await withDriver(async ({ driver }) => {
      let caught: unknown;
      try {
        await openMobileRunLedger(driver, {
          prepareSessions: undefined as unknown as () => Promise<void>
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
    });
  });

  it('claims exactly what the device host has, and no more', () => {
    expect(mobileRunLedgerCapabilities()).toEqual({
      deviceLocalLedger: true,
      backgroundResidency: false,
      pluginShell: false,
      offlineModel: false,
      executionRequiresTarget: true
    });
  });
});
