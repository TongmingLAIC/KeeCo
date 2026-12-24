import { newEntityId } from '@keeco/ids';
import type { ModelClient, ModelGenerateRequest } from '@keeco/agent-protocol';
import { isProviderHttpError } from '@keeco/model-adapters';
import type { AuthorizedNativeBinding } from '@keeco/model-gateway';
import { QuotaExceededError, type QuotaGuard } from '@keeco/quota';
import {
  computeCostMicros,
  computeUnitCostPicos,
  resolvePricingAt,
  type UsageMeter,
  type UsageRecorder
} from '@keeco/usage';
import { reserveProviderBudget, providerBudgetRequest } from './provider-budget.js';
/** The durable attempt key cannot change until historical usage rows are remapped. */
export function governedModelRequestId(request: ModelGenerateRequest): string {
  const attemptId = request.invocation?.attemptId;
  if (!attemptId) return request.auditRequestId ?? newEntityId();
  const recovery = request.recoveryAttempt;
  return Number.isSafeInteger(recovery) && Number(recovery) > 0
    ? `attempt:${attemptId}:recovery:${recovery}`
    : `attempt:${attemptId}`;
}

const TPM_WINDOW_MS = 60_000;
const tpmSubject = (providerId: string): string => `provider:${providerId}:tpm`;
/** Mirrors the rpm rule: null or < 1 means "do not enforce". */
const tpmLimitOf = (binding: AuthorizedNativeBinding): number | null => {
  const limit = binding.provider.tpmLimit;
  return limit !== null && limit >= 1 ? limit : null;
};

/**
 * Provider tpm pre-call gate: refuse BEFORE the provider call when
 * the tenant's provider token window is already over — a read-only peek, so
 * the gate never fabricates a consumed unit. When the backend cannot report
 * status the gate is skipped with a diagnosis (fail-visible, never silently
 * treated as admitted).
 */
export async function enforceTpmGate(
  quotaGuard: QuotaGuard,
  binding: AuthorizedNativeBinding,
  onError?: (message: string) => void
): Promise<void> {
  const limit = tpmLimitOf(binding);
  if (limit === null) return;
  const peek = await quotaGuard.peekRequest({
    tenantId: binding.model.tenantId,
    subject: tpmSubject(binding.provider.id),
    limit,
    windowMs: TPM_WINDOW_MS
  });
  if (peek === null) {
    onError?.(
      `provider tpm pre-check unavailable for ${binding.provider.id}; the quota backend does not expose window status`
    );
    return;
  }
  if (!peek.allowed)
    throw new QuotaExceededError(tpmSubject(binding.provider.id), peek.retryAfterMs);
}

const SPEND_WINDOW_MS = 86_400_000;
const spendSubject = (providerId: string): string => `provider:${providerId}:spend`;
/** Same rule as rpm/tpm: null or < 1 means "do not enforce". */
const spendLimitOf = (binding: AuthorizedNativeBinding): number | null => {
  const limit = binding.provider.spendLimitMicros;
  return limit !== null && limit !== undefined && limit >= 1 ? limit : null;
};

/**
 * Provider spend pre-call gate: the same read-only peek shape as
 * the tpm gate, over the tenant's provider spend window (micro-units, daily
 * sliding window). Already over the cap → refuse before the provider call; a
 * statusless backend → diagnosed skip, never a silent admission.
 */
export async function enforceSpendGate(
  quotaGuard: QuotaGuard,
  binding: AuthorizedNativeBinding,
  onError?: (message: string) => void
): Promise<void> {
  const limit = spendLimitOf(binding);
  if (limit === null) return;
  const peek = await quotaGuard.peekRequest({
    tenantId: binding.model.tenantId,
    subject: spendSubject(binding.provider.id),
    limit,
    windowMs: SPEND_WINDOW_MS
  });
  if (peek === null) {
    onError?.(
      `provider spend pre-check unavailable for ${binding.provider.id}; the quota backend does not expose window status`
    );
    return;
  }
  if (!peek.allowed)
    throw new QuotaExceededError(spendSubject(binding.provider.id), peek.retryAfterMs);
}

/**
 * Provider spend post-call accounting: charge the call's METERED
 * cost (never a client claim) into the tenant's provider spend window, but
 * ONLY on a 'recorded' ledger outcome — a replayed requestId settles as
 * 'duplicate' and never re-charges the cap, so spend enforcement obeys the
 * same receipt idempotency as billing. No pricing on record → null
 * cost → nothing to charge; an over-limit outcome refuses the NEXT call and
 * never falsifies the settled one. A cap-less provider gets the shared meter
 * back unwrapped.
 */
export function createSpendCappedRecorder(
  meter: UsageMeter,
  quotaGuard: QuotaGuard,
  binding: AuthorizedNativeBinding,
  onError?: (message: string) => void,
  snapshot?: { pricing: Record<string, unknown> | null }
): UsageRecorder {
  const limit = spendLimitOf(binding);
  const recorder: UsageRecorder =
    binding.provider.ownerUserId != null
      ? { record: (input) => meter.recordUnbilled(input) }
      : snapshot
        ? { record: (input) => meter.recordWithPricing(input, snapshot) }
        : meter;
  if (limit === null) return recorder;
  const charge = async (costMicros: number | null): Promise<void> => {
    if (costMicros === null || !Number.isSafeInteger(costMicros) || costMicros < 1) return;
    try {
      const decision = await quotaGuard.checkRequest({
        tenantId: binding.model.tenantId,
        subject: spendSubject(binding.provider.id),
        limit,
        windowMs: SPEND_WINDOW_MS,
        amount: costMicros
      });
      if (!decision.allowed)
        onError?.(
          `provider ${binding.provider.id} daily spend window is over (resets in ${decision.retryAfterMs}ms); the completed call stays billed, the next call is refused`
        );
    } catch (error) {
      onError?.(
        `provider ${binding.provider.id} spend accounting write failed (${String(error)}); cost not charged to the cap`
      );
    }
  };
  return {
    record: async (input) => {
      const settled = await recorder.record(input);
      // Only a fresh receipt charges the window — a duplicate is the same
      // bill already counted.
      if (settled.outcome === 'recorded') {
        const providerCost =
          binding.provider.ownerUserId != null
            ? input.measurements
              ? (() => {
                  const price = computeUnitCostPicos(
                    resolvePricingAt(binding.model.pricing, new Date()),
                    input.measurements,
                    input.protocol
                  );
                  return price ? (price.picos + 500_000n) / 1_000_000n : undefined;
                })()
              : computeCostMicros(resolvePricingAt(binding.model.pricing, new Date()), input.usage)
                  ?.micros
            : undefined;
        await charge(
          providerCost !== undefined && providerCost <= BigInt(Number.MAX_SAFE_INTEGER)
            ? Number(providerCost)
            : settled.costMicros
        );
      }
      return settled;
    }
  };
}

/**
 * Provider tpm post-call accounting: charge the call's real token
 * total into the tenant's provider window in one atomic weighted consume.
 * The settled result is ALWAYS propagated unchanged — the provider effect
 * already happened, so an over-limit outcome refuses the NEXT call, never
 * fabricates a failure for this one (receipt truth, V47). A cancelled or
 * failed call keeps the tokens it already burned, exactly like metering.
 */
export function createTpmAccountingClient(
  inner: ModelClient,
  quotaGuard: QuotaGuard,
  binding: AuthorizedNativeBinding,
  onError?: (message: string) => void,
  requestId?: string
): ModelClient {
  const limit = tpmLimitOf(binding);
  const account = async (tokens: number | undefined): Promise<void> => {
    if (limit === null) return;
    if (!Number.isSafeInteger(tokens) || tokens === undefined || tokens < 1) return;
    try {
      const decision = await quotaGuard.checkRequest({
        tenantId: binding.model.tenantId,
        subject: tpmSubject(binding.provider.id),
        limit,
        windowMs: TPM_WINDOW_MS,
        amount: tokens
      });
      if (!decision.allowed)
        onError?.(
          `provider ${binding.provider.id} tpm window is over (resets in ${decision.retryAfterMs}ms); the completed call is recorded, the next call is refused`
        );
    } catch (error) {
      onError?.(`provider tpm accounting write failed (${String(error)}); tokens not recorded`);
    }
  };
  return {
    id: `tpm:${inner.id}`,
    async generate(request: ModelGenerateRequest) {
      const settlements: Awaited<ReturnType<typeof reserveProviderBudget>>[] = [];
      const original = request.beforeInferenceDispatch;
      const guarded = {
        ...providerBudgetRequest(binding, request),
        beforeInferenceDispatch: async (
          current: ModelGenerateRequest,
          signal?: AbortSignal,
          attempt?: Parameters<NonNullable<ModelGenerateRequest['beforeInferenceDispatch']>>[2]
        ) => {
          if (original) await original(current, signal, attempt);
          signal?.throwIfAborted();
          // Each HTTP recovery attempt may incur cost. Never reuse a prior
          // attempt's reservation merely because generate() has not returned.
          settlements.push(
            await reserveProviderBudget(
              quotaGuard,
              binding,
              current,
              undefined,
              requestId ?? governedModelRequestId(request)
            )
          );
        }
      };
      const settle = async (
        usage: Parameters<Awaited<ReturnType<typeof reserveProviderBudget>>>[0]
      ) => {
        await Promise.all(
          settlements.map((finish, i) => finish(i === settlements.length - 1 ? usage : null))
        );
      };
      try {
        const response = await inner.generate(guarded);
        await settle(response.usage ?? null).catch((reason) =>
          onError?.(`Provider budget settlement unconfirmed: ${String(reason)}`)
        );
        await account(response.usage?.totalTokens);
        return response;
      } catch (error) {
        await settle(isProviderHttpError(error) ? (error.usage ?? null) : null).catch((reason) =>
          onError?.(`Provider budget settlement unconfirmed: ${String(reason)}`)
        );
        await account(isProviderHttpError(error) ? error.usage?.totalTokens : undefined);
        throw error;
      }
    }
  };
}
