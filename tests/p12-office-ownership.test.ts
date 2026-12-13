/**
 * P12 (B05 Office ownership): per-call resource releases are reported with
 * their ACTUAL outcome and recorded separately from the settled business
 * receipt; authorization revocation is per installation and never closes
 * other installations' or the shared service's resources. WRITTEN, NOT RUN
 * (未运行) — the unified verification phase executes these.
 *
 * Ownership classes under test:
 * - 共享连接 (shared): the root Office mount / Document store — never owned
 *   by a call, never closed by one installation's cleanup;
 * - 租户贡献/安装 (installation): installation authorization grants —
 *   revoked per installation at the next dispatch;
 * - 单次资源 (per-call): the per-call Cordis scope and call lease —
 *   released per call, with effect and failure recorded separately.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ExecutionCommand } from '@keeco/contracts';
import type { OfficeInvocationContext } from '@keeco/office';
import {
  OFFICE_USE_CAPABILITY,
  createOfficeUseTarget,
  type OfficeReleaseReporter,
  type OfficeUseDatabase
} from '@keeco/plugins/documents';
import { firstPartyOfficeAuthorizer } from '@keeco/plugins/documents';

function command(attemptId = 'attempt-1'): ExecutionCommand {
  return {
    callId: 'call-1',
    attemptId,
    leaseGeneration: 1,
    capabilityId: OFFICE_USE_CAPABILITY,
    capabilityVersion: '1.0.0',
    input: {
      operation: 'create',
      arguments: { title: 'Ownership document', format: 'pptx' },
      invocation: {
        runId: 'inner-1',
        callId: 'call-1',
        attemptId,
        generation: 1,
        bindingDigest: 'digest',
        principal: {
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          subjectId: 'user-1',
          subjectKind: 'user',
          source: 'http-session'
        },
        modelIdentifier: null,
        modelCatalogId: null,
        modelSemanticDigest: null,
        agentReleaseId: null,
        tool: {
          capability: OFFICE_USE_CAPABILITY,
          capabilityVersion: '1.0.0',
          plugin: null,
          operations: []
        }
      }
    },
    idempotencyKey: 'office-key',
    deadlineMs: 10_000,
    authorization: {
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      subject: 'user-1',
      grants: []
    },
    target: { id: 'office-use', kind: 'local-trusted' }
  };
}

/** Pool stub that authorizes the inner run (one active human participant). */
const authorizedPool = (): OfficeUseDatabase =>
  ({
    query: vi.fn(async () => ({ rows: [{ ceiling: null }] }))
  }) as unknown as OfficeUseDatabase;

const BUSINESS_RESULT = { documentId: 'office-document', version: 2 };

describe('P12/B05 — per-call release failures never forge the business receipt (V87)', () => {
  it('business success + scope release failure: receipt stays succeeded, failure recorded beside it', async () => {
    const failures: string[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      onResourceFailure: (message) => failures.push(message),
      invoke: async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        report({
          resource: 'office-cordis-scope',
          released: false,
          failure: 'fiber dispose timed out'
        });
        return BUSINESS_RESULT;
      }
    });
    const receipt = await target.execute(command());
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject(BUSINESS_RESULT);
    expect(receipt.output).toMatchObject({
      cordisScope: {
        plugin: 'keeco-office',
        loaded: true,
        release: 'failed',
        releaseFailures: [{ resource: 'office-cordis-scope', failure: 'fiber dispose timed out' }]
      }
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/office-cordis-scope release failed: fiber dispose timed out/);
  });

  it('business failure + release failure: the receipt keeps the business code; the release is recorded separately', async () => {
    const failures: string[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      onResourceFailure: (message) => failures.push(message),
      invoke: async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        report({
          resource: 'office-cordis-scope',
          released: false,
          failure: 'composition dispose rejected'
        });
        throw new Error('private upstream detail');
      }
    });
    const receipt = await target.execute(command());
    expect(receipt.outcome).toBe('failed');
    // The business failure is not rewritten into a resource code, and no
    // infrastructure detail leaks into the receipt.
    expect(receipt.error).toMatchObject({ code: 'office_unavailable' });
    expect(JSON.stringify(receipt)).not.toContain('private upstream detail');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/office-cordis-scope release failed/);
  });

  it('a call-lease release failure is reported without touching the settled result', async () => {
    const failures: string[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      onResourceFailure: (message) => failures.push(message),
      acquireCallLease: async () => ({
        release: async () => {
          throw new Error('lease drain interrupted');
        },
        cancellation: { signal: AbortSignal.abort() }
      }),
      invoke: async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        report({ resource: 'office-cordis-scope', released: true });
        return BUSINESS_RESULT;
      }
    });
    const receipt = await target.execute(command());
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({
      cordisScope: { release: 'failed' }
    });
    expect(JSON.stringify(receipt.output)).toMatch(/call-lease/);
    expect(failures.join('\n')).toMatch(/call-lease release failed: lease drain interrupted/);
  });

  it('a missing scope report is a visible contract breach, never a silent confirmation', async () => {
    const failures: string[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      onResourceFailure: (message) => failures.push(message),
      invoke: async () => BUSINESS_RESULT
    });
    const receipt = await target.execute(command());
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({
      cordisScope: { release: 'failed' }
    });
    expect(JSON.stringify(receipt.output)).toMatch(/not reported/);
    expect(failures.join('\n')).toMatch(/not reported/);
  });

  it('all resources released: the receipt confirms release and nothing is diagnosed', async () => {
    const failures: string[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      onResourceFailure: (message) => failures.push(message),
      acquireCallLease: async () => ({
        release: async () => {},
        cancellation: { signal: new AbortController().signal }
      }),
      invoke: async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        report({ resource: 'office-cordis-scope', released: true });
        return BUSINESS_RESULT;
      }
    });
    const receipt = await target.execute(command());
    expect(receipt.outcome).toBe('succeeded');
    expect(receipt.output).toMatchObject({ cordisScope: { release: 'confirmed' } });
    expect(JSON.stringify(receipt.output)).not.toMatch(/releaseFailures/);
    expect(failures).toHaveLength(0);
  });
});

describe('P12/B05 — one installation revocation never closes other resources (V86)', () => {
  it('per-call cleanup failure leaves the shared service serving the next call', async () => {
    // The shared service models the composition root's ROOT Office mount:
    // per-call scopes come and go, it is never released by a call.
    const sharedService = { invocations: 0, released: false };
    const perCallScopes: { released: boolean }[] = [];
    const target = createOfficeUseTarget({
      engine: authorizedPool(),
      invoke: async (
        _context: OfficeInvocationContext,
        _operation: string,
        _body: string,
        _key: string,
        report: OfficeReleaseReporter
      ) => {
        sharedService.invocations += 1;
        const scope = { released: false };
        perCallScopes.push(scope);
        // First call's scope cleanup fails; the business result stands.
        if (sharedService.invocations === 1) {
          report({ resource: 'office-cordis-scope', released: false, failure: 'dispose hung' });
        } else {
          scope.released = true;
          report({ resource: 'office-cordis-scope', released: true });
        }
        return BUSINESS_RESULT;
      }
    });
    const first = await target.execute(command('attempt-1'));
    const second = await target.execute(command('attempt-2'));
    expect(first.outcome).toBe('succeeded');
    expect(second.outcome).toBe('succeeded');
    expect(first.output).toMatchObject({ cordisScope: { release: 'failed' } });
    expect(second.output).toMatchObject({ cordisScope: { release: 'confirmed' } });
    // No latch: the failure of one call's cleanup never closes the shared
    // service or blocks the next installation's dispatch.
    expect(sharedService.invocations).toBe(2);
    expect(sharedService.released).toBe(false);
    expect(perCallScopes[0]!.released).toBe(false);
    expect(perCallScopes[1]!.released).toBe(true);
  });

  it('authorization revokes one installation while its siblings keep dispatching', async () => {
    const actor = { tenantId: 'tenant-1', userId: 'user-1' };
    const requestOf = (installationId: string) => ({
      installationId,
      operation: 'inspect',
      actor,
      source: 'model' as const
    });
    const refusals: string[] = [];
    const before = firstPartyOfficeAuthorizer({
      installations: ['deployment:keeco.office.office', 'installed-office'],
      onRefused: (reason) => refusals.push(reason)
    });
    await expect(before.authorize(requestOf('deployment:keeco.office.office'))).resolves.toBe(true);
    await expect(before.authorize(requestOf('installed-office'))).resolves.toBe(true);
    // Uninstall one installation: the composition rebuilds the grant WITHOUT
    // its pin — exactly that installation is refused, its sibling unaffected.
    const afterUninstall = firstPartyOfficeAuthorizer({
      installations: ['deployment:keeco.office.office'],
      onRefused: (reason) => refusals.push(reason)
    });
    await expect(afterUninstall.authorize(requestOf('installed-office'))).resolves.toBe(false);
    await expect(
      afterUninstall.authorize(requestOf('deployment:keeco.office.office'))
    ).resolves.toBe(true);
    expect(refusals.join('\n')).toMatch(/not a pinned first-party Office identity/);
    // Deployment liveness is the one shared-wide switch: a closed host
    // refuses every dispatch — that is a process fact, not a tenant action.
    const closedHost = firstPartyOfficeAuthorizer({
      installations: ['deployment:keeco.office.office'],
      isLive: () => false
    });
    await expect(closedHost.authorize(requestOf('deployment:keeco.office.office'))).resolves.toBe(
      false
    );
  });

  it('an unpinned minted family member is refused; each refusal says why', async () => {
    const refusals: string[] = [];
    const authorizer = firstPartyOfficeAuthorizer({
      installationPrefixes: ['collaboration:'],
      onRefused: (reason) => refusals.push(reason)
    });
    const request = {
      installationId: 'collaboration:inner-1',
      operation: 'inspect',
      actor: { tenantId: 'tenant-1', userId: 'user-1' },
      source: 'model' as const
    };
    await expect(authorizer.authorize(request)).resolves.toBe(true);
    // A model cannot mint a sibling family by naming it.
    await expect(
      authorizer.authorize({ ...request, installationId: 'collaboration-evil:inner-1' })
    ).resolves.toBe(false);
    await expect(
      authorizer.authorize({ ...request, operation: 'not-an-office-operation' })
    ).resolves.toBe(false);
    expect(refusals.join('\n')).toMatch(/not an Office operation/);
    expect(refusals.join('\n')).toMatch(/not a pinned first-party Office identity/);
  });
});
