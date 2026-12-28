/**
 * P12 (B04 provider tpm): amount-aware quota windows, the read-only peek,
 * and the governed model path's tpm pre-call gate + post-call token
 * accounting. WRITTEN, NOT RUN — the unified verification phase
 * executes these.
 *
 * Invariants proven here:
 * - a consume may spend a whole call's tokens atomically; the settled result
 *   is NEVER altered by accounting (the provider effect already happened);
 * - the pre-call gate is a peek — it fabricates no consumed unit and throws
 *   QuotaExceededError only when the window is already over;
 * - a backend that cannot report status is a DIAGNOSED skip, never a silent
 *   admission or refusal;
 * - a cancelled/failed provider call keeps the tokens it burned (metering
 *   parity) and rethrows the original error.
 */
import { describe, expect, it } from 'vitest';
import {
  InMemoryRateWindow,
  QuotaExceededError,
  QuotaGuard,
  createInMemoryRateWindows,
  type RateWindow,
  type RateWindowFactory
} from '@keeco/quota';
import {
  createTpmAccountingClient,
  enforceTpmGate,
  governedModelRequestId
} from '@keeco/execution-plane';
import type { AuthorizedModelBinding } from '@keeco/model-gateway';
import { ProviderHttpError, type ModelClient, type ModelResponse } from '@keeco/agent-runtime';

describe('P12/B04 — amount-aware quota windows (in-memory)', () => {
  it('spends multi-unit amounts atomically and validates them', async () => {
    const window = new InMemoryRateWindow();
    const first = await window.consume('provider:p1:tpm', 1_000, 60_000, 600);
    expect(first).toMatchObject({ allowed: true, remaining: 400 });
    const second = await window.consume('provider:p1:tpm', 1_000, 60_000, 600);
    expect(second.allowed).toBe(false);
    expect(second.remaining).toBe(0);
    // A single call larger than the whole limit refuses.
    const huge = await new InMemoryRateWindow().consume('b', 100, 60_000, 101);
    expect(huge.allowed).toBe(false);
    await expect(window.consume('b', 10, 60_000, 0)).rejects.toThrow(/安全正整数/);
    await expect(window.consume('b', 10, 60_000, 1.5)).rejects.toThrow(/安全正整数/);
  });

  it('status peeks without spending and reports the consumed total', async () => {
    const window = new InMemoryRateWindow();
    const empty = await window.status('provider:p1:tpm', 1_000, 60_000);
    expect(empty).toMatchObject({ allowed: true, consumed: 0, remaining: 1_000 });
    await window.consume('provider:p1:tpm', 1_000, 60_000, 900);
    const nearFull = await window.status('provider:p1:tpm', 1_000, 60_000);
    expect(nearFull).toMatchObject({ allowed: true, consumed: 900, remaining: 100 });
    await window.consume('provider:p1:tpm', 1_000, 60_000, 200);
    const over = await window.status('provider:p1:tpm', 1_000, 60_000);
    expect(over.allowed).toBe(false);
    // The peek spent nothing: the consumed total still reflects the spends.
    expect(over.consumed).toBe(1_100);
  });

  it('QuotaGuard.checkRequest carries the amount and peekRequest returns null without status', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const charged = await guard.checkRequest({
      tenantId: 't1',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000,
      amount: 750
    });
    expect(charged.allowed).toBe(true);
    const peeked = await guard.peekRequest({
      tenantId: 't1',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000
    });
    expect(peeked).not.toBeNull();
    expect(peeked).toMatchObject({ allowed: true, consumed: 750 });

    // A backend that cannot report status yields a null peek — the caller
    // decides policy; the guard never invents a verdict.
    const statusless: RateWindowFactory = {
      forTenant: (): RateWindow => ({
        consume: () => Promise.resolve({ allowed: true, remaining: 1, resetAtMs: 0 })
      })
    };
    await expect(
      new QuotaGuard(statusless).peekRequest({
        tenantId: 't1',
        subject: 's',
        limit: 1,
        windowMs: 1_000
      })
    ).resolves.toBeNull();
  });
});

const bindingOf = (tpmLimit: number | null, providerId = 'p1'): AuthorizedModelBinding =>
  ({
    model: {
      id: 'mc1',
      modelId: 'm1',
      tenantId: 'tenant-p12',
      contextLength: 800,
      maxOutputTokens: 200
    },
    route: { id: 'r1', protocol: 'openai.chat', upstreamModelId: 'up-m1' },
    provider: { id: providerId, name: 'Provider One', rpmLimit: null, tpmLimit }
  }) as unknown as AuthorizedModelBinding;

describe('P12/B04 — provider tpm pre-call gate', () => {
  it('refuses before the provider call only when the window is already over', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    await guard.checkRequest({
      tenantId: 'tenant-p12',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000,
      amount: 1_200
    });
    await expect(enforceTpmGate(guard, bindingOf(1_000))).rejects.toBeInstanceOf(
      QuotaExceededError
    );
    // A different provider's window is independent — same tenant, other subject.
    await expect(enforceTpmGate(guard, bindingOf(1_000, 'p2'))).resolves.toBeUndefined();
  });

  it('is a no-op without a limit, and a DIAGNOSED skip when the backend cannot peek', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    await expect(enforceTpmGate(guard, bindingOf(null))).resolves.toBeUndefined();
    await expect(enforceTpmGate(guard, bindingOf(0))).resolves.toBeUndefined();

    const statusless: RateWindowFactory = {
      forTenant: (): RateWindow => ({
        consume: () => Promise.resolve({ allowed: true, remaining: 1, resetAtMs: 0 })
      })
    };
    const diagnoses: string[] = [];
    await expect(
      enforceTpmGate(new QuotaGuard(statusless), bindingOf(1_000), (m) => diagnoses.push(m))
    ).resolves.toBeUndefined();
    expect(diagnoses.join('\n')).toMatch(/does not expose window status/);
  });
});

const responseOf = (totalTokens: number): ModelResponse =>
  ({
    content: 'p12 tpm answer',
    toolCalls: [],
    usage: { promptTokens: totalTokens - 7, completionTokens: 7, totalTokens }
  }) as ModelResponse;

describe('P12/B04 — provider tpm post-call accounting', () => {
  const innerOf = (response?: ModelResponse, error?: Error): ModelClient => ({
    id: 'inner-p12',
    generate: async () => {
      if (error) throw error;
      return response!;
    }
  });

  it('charges the settled token total and propagates the result unchanged', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const response = responseOf(640);
    const client = createTpmAccountingClient(innerOf(response), guard, bindingOf(1_000));
    await expect(client.generate({ transcript: [], tools: [] })).resolves.toBe(response);
    const peek = await guard.peekRequest({
      tenantId: 'tenant-p12',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000
    });
    expect(peek).toMatchObject({ consumed: 640 });
  });

  it('an over-limit completed call is recorded and DIAGNOSED — its result is never faked', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const response = responseOf(2_000);
    const diagnoses: string[] = [];
    const over = createTpmAccountingClient(innerOf(response), guard, bindingOf(1_000), (m) =>
      diagnoses.push(m)
    );
    await expect(over.generate({ transcript: [], tools: [] })).resolves.toBe(response);
    expect(diagnoses).toHaveLength(1);
    expect(diagnoses[0]).toMatch(/next call is refused/);
    // The next pre-call gate refuses: the window is durably over.
    await expect(enforceTpmGate(guard, bindingOf(1_000))).rejects.toBeInstanceOf(
      QuotaExceededError
    );
  });

  it('a failed provider call keeps the tokens it burned and rethrows the original error', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const burned = new ProviderHttpError('provider_refused', 429, 'provider dropped the call', {
      promptTokens: 90,
      completionTokens: 10,
      totalTokens: 100
    });
    const client = createTpmAccountingClient(innerOf(undefined, burned), guard, bindingOf(1_000));
    await expect(client.generate({ transcript: [], tools: [] })).rejects.toBe(burned);
    const peek = await guard.peekRequest({
      tenantId: 'tenant-p12',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000
    });
    expect(peek).toMatchObject({ consumed: 100 });
  });

  it('a quota write failure is diagnosed and the result still flows through', async () => {
    const failing: RateWindowFactory = {
      forTenant: (): RateWindow => ({
        consume: () => Promise.reject(new Error('quota backend down'))
      })
    };
    const response = responseOf(500);
    const diagnoses: string[] = [];
    const client = createTpmAccountingClient(
      innerOf(response),
      new QuotaGuard(failing),
      bindingOf(1_000),
      (m) => diagnoses.push(m)
    );
    await expect(client.generate({ transcript: [], tools: [] })).resolves.toBe(response);
    expect(diagnoses.join('\n')).toMatch(/tokens not recorded/);
  });

  it('no tpm limit means no accounting writes at all', async () => {
    const guard = new QuotaGuard(createInMemoryRateWindows());
    const response = responseOf(500);
    const client = createTpmAccountingClient(innerOf(response), guard, bindingOf(null));
    await expect(client.generate({ transcript: [], tools: [] })).resolves.toBe(response);
    const peek = await guard.peekRequest({
      tenantId: 'tenant-p12',
      subject: 'provider:p1:tpm',
      limit: 1_000,
      windowMs: 60_000
    });
    expect(peek).toMatchObject({ consumed: 0 });
  });
});

describe('P12/B04 — request id derivation stays stable', () => {
  it('the attempt-derived id is unchanged (billing identity beats delivery count)', () => {
    expect(governedModelRequestId({ invocation: { attemptId: 'a1' } } as never)).toBe('attempt:a1');
    // Without an attempt a fresh UUID-v7 entity id is minted.
    expect(governedModelRequestId({} as never)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
