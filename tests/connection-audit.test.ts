import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { AuthorizationPortService, openSqliteAuthorizationAuditStore } from '@keeco/identity';
import {
  EgressService,
  openSqliteEgressAuditStore,
  runWithAuthorizedFetch
} from '@keeco/connections';
import type { AuthorizationRequest } from '@keeco/contracts';

let root: string;
let db: SqliteDatabase;
const request: AuthorizationRequest = {
  principal: {
    kind: 'account',
    accountId: newEntityId(),
    scope: { tenantId: newEntityId(), userId: newEntityId() },
    proof: { kind: 'session', sessionId: newEntityId() }
  },
  action: 'connector.invoke',
  resource: {
    type: 'fixture.resource',
    id: newEntityId(),
    scope: { tenantId: 'fixture', userId: 'owner' }
  }
};
const allow = () => ({
  effect: 'allow' as const,
  decisionId: newEntityId(),
  policyVersion: 'fixture/v1',
  expiresAt: null,
  obligations: [{ kind: 'audit' as const }]
});
const bind = (service: EgressService) =>
  service.bind({
    tenantId: 'fixture',
    connectionId: request.resource.id!,
    provider: {
      id: 'fixture',
      title: 'Fixture',
      appTypes: ['product'],
      clientTypes: ['public'],
      authMethods: [],
      scopes: {},
      endpoints: { origins: ['https://fixture.invalid'] },
      hooks: {}
    },
    operation: {
      id: 'read',
      version: '1.0.0',
      title: 'Read',
      effect: 'none',
      requiredScopes: [],
      dataClasses: [],
      resourceType: 'fixture.resource',
      inputSchema: {},
      timeoutMs: 5000
    },
    call: { runId: newEntityId(), callId: newEntityId(), attemptId: newEntityId(), generation: 1 },
    obligations: [{ kind: 'audit' }],
    credential: { read: async () => ({ accessToken: 'must-not-be-logged' }) }
  });

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-connection-audit-'));
  db = await SqliteDatabase.open(join(root, 'audit.sqlite'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await db.close();
  await rm(root, { recursive: true, force: true });
});

it('persists authorization and each HTTP attempt across SQLite restart without request secrets', async () => {
  const auth = await openSqliteAuthorizationAuditStore(db);
  const egress = await openSqliteEgressAuditStore(db);
  const port = new AuthorizationPortService(new Context(), {
    hostAuthority: 'account',
    auditRequired: true,
    auditSink: (entry) => auth.append(entry)
  });
  port.evaluator('fixture.resource', { authority: 'account', evaluate: async () => allow() });
  const decision = await port.authorize(request);
  expect(decision.effect).toBe('allow');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}'))
  );
  await bind(
    new EgressService(new Context(), {
      auditRequired: true,
      auditSink: (entry) => egress.append(entry)
    })
  )('https://fixture.invalid/private/path?token=secret#fragment');
  await db.close();
  db = await SqliteDatabase.open(join(root, 'audit.sqlite'));
  expect((await db.query('SELECT * FROM authorization_decisions')).rows).toHaveLength(1);
  const rows = (await db.query('SELECT * FROM connection_egress_audit')).rows;
  expect(rows).toHaveLength(2);
  const text = JSON.stringify(rows);
  expect(text).toContain('prepared');
  expect(text).toContain('response');
  expect(text).not.toMatch(/private|token|secret|fragment|must-not-be-logged/);
});

it('refuses authorization when its durable audit fails', async () => {
  const port = new AuthorizationPortService(new Context(), {
    hostAuthority: 'account',
    auditRequired: true,
    auditSink: async () => {
      throw new Error('database offline');
    }
  });
  port.evaluator('fixture.resource', { authority: 'account', evaluate: async () => allow() });
  expect(await port.authorize(request)).toMatchObject({
    effect: 'unavailable',
    reason: 'authority_offline'
  });
});

it('does not send HTTP when the prepared audit cannot persist', async () => {
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await expect(
    bind(
      new EgressService(new Context(), {
        auditRequired: true,
        auditSink: async () => {
          throw new Error('disk full');
        }
      })
    )('https://fixture.invalid/a')
  ).rejects.toMatchObject({ code: 'egress_audit_failed' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['shorter-expiry', 'replace-evaluator'] as const)(
  'refuses an audited allow after %s while the audit was pending',
  async (change) => {
    const store = await openSqliteAuthorizationAuditStore(db);
    const originalExpiry = new Date(Date.now() + 60_000).toISOString();
    let expiry = originalExpiry;
    let writes = 0;
    const evaluate = async () => ({ ...allow(), expiresAt: expiry });
    const port = new AuthorizationPortService(new Context(), {
      hostAuthority: 'account',
      auditRequired: true,
      auditSink: async (entry) => {
        await store.append(entry);
        if (++writes !== 1) return;
        if (change === 'shorter-expiry') expiry = new Date(Date.now() + 30_000).toISOString();
        else {
          remove();
          port.evaluator('fixture.resource', { authority: 'account', evaluate });
        }
      }
    });
    const remove = port.evaluator('fixture.resource', { authority: 'account', evaluate });
    expect(await port.authorize(request)).toMatchObject({ effect: 'unavailable' });
    const rows = (
      await db.query('SELECT effect,payload FROM authorization_decisions ORDER BY occurred_at,id')
    ).rows;
    expect(rows.map((row) => row['effect'])).toEqual(['allow', 'unavailable']);
    expect(JSON.parse(String(rows[1]!['payload'])).supersedesDecisionId).toBeTruthy();
  }
);

it('does not allow a missing required sink or a stalled authorization audit', async () => {
  for (const options of [{}, { auditSink: async () => new Promise<void>(() => {}) }]) {
    const port = new AuthorizationPortService(new Context(), {
      hostAuthority: 'account',
      auditRequired: true,
      auditTimeoutMs: 10,
      ...options
    });
    port.evaluator('fixture.resource', { authority: 'account', evaluate: async () => allow() });
    expect(await port.authorize(request)).toMatchObject({ effect: 'unavailable' });
  }
});

it('does not send after cancellation while the prepared audit is still pending', async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const abort = new AbortController();
  const pending = bind(
    new EgressService(new Context(), {
      auditRequired: true,
      auditSink: async () => {
        entered();
        await gate;
      }
    })
  )('https://fixture.invalid/a', { signal: abort.signal });
  await started;
  abort.abort();
  await expect(pending).rejects.toMatchObject({ code: 'egress_request_failed' });
  release();
  await gate;
  expect(fetch).not.toHaveBeenCalled();
});

it('retains each redirect and retry exchange and surfaces response-audit failure after a hook catches it', async () => {
  const store = await openSqliteEgressAuditStore(db);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/next' } }))
    .mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const service = new EgressService(new Context(), {
    auditRequired: true,
    auditSink: (entry) => store.append(entry)
  });
  await bind(service)('https://fixture.invalid/start');
  const entries = service.auditLog();
  expect(entries.map((entry) => entry.outcome)).toEqual([
    'prepared',
    'response',
    'prepared',
    'response'
  ]);
  expect(new Set(entries.map((entry) => entry.requestId)).size).toBe(1);
  expect(new Set(entries.map((entry) => entry.exchangeId)).size).toBe(2);
  const failing = bind(
    new EgressService(new Context(), {
      auditRequired: true,
      auditSink: async (entry) => {
        if (entry.outcome === 'response') throw new Error('disk full');
      }
    })
  );
  await failing('https://fixture.invalid/a').catch(() => undefined);
  await expect(failing.settle!()).rejects.toMatchObject({ code: 'egress_audit_failed' });
});

it('closes the fetch capability before draining work so a late chained request cannot escape settlement', async () => {
  let finish!: (response: Response) => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
        entered();
      })
  );
  vi.stubGlobal('fetch', fetch);
  const bound = bind(
    new EgressService(new Context(), { auditRequired: true, auditSink: async () => {} })
  );
  const chain = bound('https://fixture.invalid/first')
    .then(() => bound('https://fixture.invalid/late'))
    .catch(() => undefined);
  await started;
  const settling = bound.settle!();
  finish(new Response('{}'));
  await settling;
  await new Promise<void>((resolve) => setImmediate(resolve));
  const sends = fetch.mock.calls.length;
  finish(new Response('{}'));
  await chain;
  expect(sends).toBe(1);
});

it.each([false, true])(
  'records the represented owner for device authorization (agent run: %s)',
  async (asRun) => {
    const audit = await openSqliteAuthorizationAuditStore(db);
    const port = new AuthorizationPortService(new Context(), {
      hostAuthority: 'account',
      auditRequired: true,
      auditSink: (entry) => audit.append(entry)
    });
    port.evaluator('fixture.resource', { authority: 'account', evaluate: async () => allow() });
    port.evaluator('delegation', { authority: 'account', evaluate: async () => allow() });
    const accountId = newEntityId();
    const device = {
      kind: 'device' as const,
      deviceId: newEntityId(),
      onBehalfOf: { kind: 'account' as const, accountId },
      proof: {
        kind: 'device' as const,
        keyId: 'private-proof-reference',
        verifiedBy: 'device-registry' as const
      }
    };
    const decision = await port.authorize({
      ...request,
      principal: asRun
        ? {
            kind: 'agent-run',
            runId: newEntityId(),
            delegationId: newEntityId(),
            scope: request.resource.scope,
            initiator: device
          }
        : device
    });
    expect(decision.effect).toBe('allow');
    const rows = (
      await db.query('SELECT payload FROM authorization_decisions WHERE id = ?', [
        decision.decisionId
      ])
    ).rows;
    expect(JSON.parse(String(rows[0]!.payload))).toMatchObject({
      representedKind: 'account',
      representedId: accountId
    });
    expect(JSON.stringify(rows)).not.toContain('private-proof-reference');
  }
);

it.each(['read', 'readSnapshot'] as const)(
  'closes a failed hook while credential %s is stalled',
  async (method) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const network = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', network);
    const service = new EgressService(new Context());
    const originalBind = service.bind.bind(service);
    vi.spyOn(service, 'bind').mockImplementation((input) =>
      originalBind({
        ...input,
        credential: {
          read: async () => {
            started();
            await gate;
            return {};
          },
          ...(method === 'readSnapshot'
            ? {
                readSnapshot: async () => {
                  started();
                  await gate;
                  return { credential: {}, revision: 1 };
                }
              }
            : {})
        }
      })
    );
    const fetch = bind(service);
    let observed: unknown;
    const work = runWithAuthorizedFetch(fetch, async () => {
      void fetch('https://fixture.invalid').catch(() => undefined);
      await reading;
      throw new Error('hook_failed');
    }).catch((error: unknown) => {
      observed = error;
    });
    await reading;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const atClose = observed;
    release();
    await work;
    await new Promise((resolve) => setImmediate(resolve));
    expect(atClose).toMatchObject({ message: 'hook_failed' });
    expect(network).not.toHaveBeenCalled();
  }
);
