import { afterEach, describe, expect, test } from 'vitest';
import { configSchema } from '@keeco/config';
import { Context } from '@keeco/cordis';
import {
  buildWorkerCapabilityRegistrations,
  websearchTenantAuthorization,
  type TenantPermissionAuthority
} from '@keeco/execution-plane';
import type { WebSearchActor } from '@keeco/websearch';

/**
 * P12/B03 — websearch dispatch-time authorization.
 *
 * WRITTEN, NOT RUN (未运行): static delivery under the P01–P15 no-execution
 * rule; exercised at P16 unified verification.
 *
 * The owner-mounted websearch capability row used to be built with
 * `authorization: null` — every operation then refused with 'unavailable'
 * while the construction comment claimed the consuming worker's identity
 * stack enforced per-request authorization; nothing ever injected it. These
 * cases pin the fix: one shared adapter (websearchTenantAuthorization) maps
 * the sealed actor facts to tenant permissions on EVERY call, and the
 * capability row itself carries real dispatch-time authorization.
 */

const actor: WebSearchActor = {
  tenantId: 'tenant-p12',
  workspaceId: 'workspace-p12',
  subject: { kind: 'user', id: 'alice' }
};

const serviceActor: WebSearchActor = {
  tenantId: 'tenant-p12',
  workspaceId: 'workspace-p12',
  subject: { kind: 'service', id: 'svc-1' }
};

type Query = Parameters<TenantPermissionAuthority['authorize']>[0];

function recordingAuthority(allowed: boolean): TenantPermissionAuthority & { calls: Query[] } {
  const calls: Query[] = [];
  return {
    calls,
    async authorize(query) {
      calls.push(query);
      return { allowed, reason: allowed ? 'allow' : 'not_granted' };
    }
  };
}

describe('websearchTenantAuthorization — the one shared permission mapping', () => {
  test('search and fetch map to workspace.access', async () => {
    const authority = recordingAuthority(true);
    const authorization = websearchTenantAuthorization(authority);
    const signal = new AbortController().signal;
    for (const operation of ['search', 'fetch'] as const)
      expect(await authorization.authorize(actor, operation, signal)).toBe(true);
    expect(authority.calls.map((call) => call.permission)).toEqual([
      'workspace.access',
      'workspace.access'
    ]);
  });

  test('only sealed actor facts enter the query — tenant scope and subject, never payload', async () => {
    const authority = recordingAuthority(true);
    await websearchTenantAuthorization(authority).authorize(
      serviceActor,
      'search',
      new AbortController().signal
    );
    expect(authority.calls).toHaveLength(1);
    expect(authority.calls[0]).toEqual({
      subjectId: 'svc-1',
      subjectKind: 'service',
      scope: { kind: 'tenant', tenantId: 'tenant-p12' },
      permission: 'workspace.access'
    });
  });

  test('a denied decision resolves false; a null authority denies every operation (fail-closed)', async () => {
    const denied = websearchTenantAuthorization(recordingAuthority(false));
    const signal = new AbortController().signal;
    expect(await denied.authorize(actor, 'search', signal)).toBe(false);
    const unauthenticated = websearchTenantAuthorization(null);
    for (const operation of ['search', 'fetch'] as const)
      expect(await unauthenticated.authorize(actor, operation, signal)).toBe(false);
  });
});

describe('owner-mounted websearch row carries real dispatch-time authorization', () => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
  });

  function buildRow(tenantAuthorization?: TenantPermissionAuthority) {
    const registrations = buildWorkerCapabilityRegistrations({
      pool: {} as never,
      config: configSchema.parse({}),
      log: () => undefined,
      windows: {} as never,
      ...(tenantAuthorization ? { tenantAuthorization } : {})
    });
    const row = registrations.rows.find((entry) => entry.name === '@keeco/websearch');
    if (!row) throw new Error('websearch capability row is missing');
    return row;
  }

  async function mountedService(tenantAuthorization: TenantPermissionAuthority) {
    const ctx = new Context();
    const fiber = ctx.plugin(buildRow(tenantAuthorization).plugin);
    cleanup.push(() => fiber.dispose());
    await fiber.await();
    return ctx.websearch.service;
  }

  test('the row builds without an injected authority (default identity directory wiring)', () => {
    // Construction only — the default path builds a real
    // IdentityAuthorizationService over the pool; nothing connects until a
    // call is authorized and dispatched.
    expect(buildRow()).toBeTruthy();
  });

  test('a denied search refuses with policy_denied before any store access, carrying the sealed mapping', async () => {
    const authority = recordingAuthority(false);
    const service = await mountedService(authority);
    await expect(service.search(actor, { query: 'keeco runtime' })).rejects.toMatchObject({
      code: 'policy_denied',
      reason: 'not_authorized'
    });
    expect(authority.calls).toEqual([
      {
        subjectId: 'alice',
        subjectKind: 'user',
        scope: { kind: 'tenant', tenantId: 'tenant-p12' },
        permission: 'workspace.access'
      }
    ]);
  });

  test('each dispatch re-asks the authority — a mid-flight revocation lands on the next call', async () => {
    let allowed = true;
    const calls: Query[] = [];
    const authority: TenantPermissionAuthority = {
      async authorize(query) {
        calls.push(query);
        return { allowed, reason: allowed ? 'allow' : 'not_granted' };
      }
    };
    const service = await mountedService(authority);
    // First call is authorized; the provider store is the row's PG
    // port, so the call itself surfaces as an infrastructure refusal — what
    // matters here is that it PASSED authorization (not policy_denied).
    await expect(service.search(actor, { query: 'first' })).rejects.not.toMatchObject({
      code: 'policy_denied'
    });
    allowed = false;
    await expect(service.search(actor, { query: 'second' })).rejects.toMatchObject({
      code: 'policy_denied'
    });
    expect(calls).toHaveLength(2);
  });
});
