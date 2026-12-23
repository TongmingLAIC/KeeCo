import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import type { RunRecord } from '@keeco/agent-runtime';
import { configSchema } from '@keeco/config';
import {
  SafeWebTransport,
  WebSearchService,
  resolveWebProxyForUrl,
  websearchTools
} from '@keeco/plugins/websearch';
import { sqliteEngine } from '@keeco/storage/driver';
import { HostKeyProvider } from '../apps/api/src/host-key-provider.js';
import { personalWebSearchOptions } from '../apps/api/src/personal/websearch.js';
import { MobileSqliteDriver } from '../apps/mobile/host/sqlite-driver.js';
import { NodeSqliteBinding } from './helpers/mobile-sqlite-binding.js';

it('uses the configured provider and desktop proxy, meters reads and stops after revocation', async () => {
  const db = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  const engine = sqliteEngine(db);
  const permits = vi.fn(async () => true);
  const host = { engine, workspaceId: 'workspace', permits };
  const rate = { checkRequest: vi.fn(async () => ({ allowed: true })) };
  const config = configSchema.parse({ websearch: { defaultProvider: 'bing' } }).websearch;
  const proxyUrl = 'http://proxy.example:8080';
  const hostKey = new HostKeyProvider({
    transport: {
      request: async (op) => (op === 'host.info' ? { systemProxy: true } : { proxyUrl }),
      close: async () => {}
    }
  });
  const options = await personalWebSearchOptions(db, host, config, rate, hostKey);
  const transport = new SafeWebTransport();
  const request = vi.spyOn(transport, 'request').mockImplementation(async (input) => {
    await input.policy();
    expect(await resolveWebProxyForUrl(new URL(input.url), options, input.signal)).toBe(proxyUrl);
    const search = input.purpose === 'provider';
    const body = Buffer.from(search ? '<rss><channel/></rss>' : '<article>Source text</article>');
    Object.assign(input.observation!, { bytes: body.length, requestCount: 1 });
    return {
      statusCode: 200,
      contentType: search ? 'application/rss+xml' : 'text/html',
      body,
      finalUrl: input.url,
      truncated: false,
      revalidate: async () => {}
    };
  });
  const service = new WebSearchService({ ...options, transport });
  const authorizeRun = vi.fn(async () => true);
  const [search, fetch] = websearchTools({ web: () => service, authorizeRun });
  const run = {
    tenantId: 'tenant',
    workspaceId: host.workspaceId,
    input: { principal: { subject: { kind: 'user', id: 'owner' } } }
  } as RunRecord;
  const page = { url: 'https://example.org/story' };
  try {
    await expect(search!.run({ query: 'topic' }, run)).resolves.toMatchObject({
      results: [],
      guidance: expect.stringContaining('web.fetch')
    });
    expect(new URL(request.mock.calls[0]![0].url).searchParams.get('format')).toBe('rss');
    await expect(fetch!.run(page, run)).resolves.toMatchObject({ result: { body: 'Source text' } });
    expect(permits).toHaveBeenCalledWith(
      { tenantId: 'tenant', userId: 'owner' },
      'workspace.access'
    );
    expect(rate.checkRequest).toHaveBeenCalledTimes(4);
    await personalWebSearchOptions(db, host, config, rate);
    expect(
      (
        await db.query(
          'SELECT a.action, u.status FROM websearch_audit a JOIN usage_nonmodel_events u ON u.id=a.id ORDER BY a.action'
        )
      ).rows
    ).toEqual([
      { action: 'websearch.fetch.allowed', status: 'succeeded' },
      { action: 'websearch.search.allowed', status: 'succeeded' }
    ]);
    const denied = { code: 'policy_denied' };
    await expect(fetch!.run(page, { ...run, workspaceId: 'other' })).rejects.toMatchObject(denied);
    authorizeRun.mockResolvedValueOnce(false);
    await expect(fetch!.run(page, run)).rejects.toMatchObject(denied);
    permits.mockResolvedValue(false);
    await expect(search!.run({ query: 'topic' }, run)).rejects.toMatchObject(denied);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    await service.close();
    await hostKey.close();
    await db.close();
  }
});

it('preserves usage and audit records when reopening separate v1 web search domains', async () => {
  const { applyWebSearchSchema } = await import('@keeco/local-schema');
  const { SqlNonModelUsageLedger, usageNonModelEventsTable } = await import('@keeco/usage');
  const { SqlWebSearchAudit, webSearchAuditTable } = await import('@keeco/plugins/websearch');
  const db = MobileSqliteDriver.open(
    new NodeSqliteBinding(':memory:', new DatabaseSync(':memory:'))
  );
  try {
    const engine = sqliteEngine(db);
    const domains = [
      ['usage-nonmodel', usageNonModelEventsTable],
      ['websearch-audit', webSearchAuditTable]
    ] as const;
    for (const [domain, table] of domains)
      await db.migrate(
        domain,
        1,
        engine.createTable(table).map((sql) => ({ sql }))
      );
    const event = {
      id: 'existing-search',
      tenantId: 'tenant',
      subject: { kind: 'user', id: 'owner' }
    } as const;
    const at = new Date().toISOString();
    await new SqlNonModelUsageLedger(engine).recordNonModel({
      ...event,
      kind: 'nonmodel',
      requestId: event.id,
      service: 'websearch',
      action: 'search',
      status: 'succeeded',
      errorCode: null,
      requestCount: 1,
      receivedBytes: 128,
      sentBytes: 32,
      occurredAt: at
    });
    await new SqlWebSearchAudit(engine).record({
      ...event,
      action: 'websearch.search.allowed',
      resourceId: event.subject.id,
      payload: { status: 'succeeded' },
      at
    });
    const snapshot = async () => ({
      usage: (await db.query('SELECT * FROM usage_nonmodel_events')).rows,
      audit: (await db.query('SELECT * FROM websearch_audit')).rows,
      migrations: (
        await db.query(
          "SELECT * FROM keeco_domain_migrations WHERE domain IN ('usage-nonmodel','websearch-audit') ORDER BY domain"
        )
      ).rows
    });
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      await applyWebSearchSchema(db, usageNonModelEventsTable, webSearchAuditTable);
      expect(await snapshot()).toEqual(before);
    }
  } finally {
    await db.close();
  }
});
