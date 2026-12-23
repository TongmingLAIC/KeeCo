import { localUsageMeter, configureLocalUsageLookup } from './local-usage.js';
import { openSqliteModelGraphStore } from './storage/model-graph-store.js';
import type { BoundModel } from '@keeco/agent-runtime';
import {
  resolveNativeBinding,
  modelParameterCapabilities,
  type ModelPrincipal
} from '@keeco/model-gateway/portable';
import { newEntityId } from '@keeco/ids';
import {
  isLanguageProtocol,
  isTransientProviderRefusal,
  transientRetryDelay
} from '@keeco/model-adapters';
import {
  compileModelParameters,
  parameterProfileOf,
  parameterProfileDigest
} from '@keeco/model-adapters/providers/parameters';

import type { SqliteDatabase } from '@keeco/storage';
import { QuotaGuard, openSqliteBudgetReservations, type RateWindow } from '@keeco/quota';
import {
  createGovernedNativeModelCall,
  type GoalModelBudgetResolver
} from '@keeco/execution-plane';
import {
  PersonalLocalModelAccessPolicy,
  createProviderUsageLookup,
  type ModelCatalogStore,
  type NativeModelCall,
  type TraceSink,
  type ProviderCredentialResolver
} from '@keeco/model-gateway';

export async function boundDataGenerationBody(
  store: ModelCatalogStore,
  principal: ModelPrincipal,
  bound: BoundModel,
  body: Record<string, unknown>
) {
  const binding = await resolveNativeBinding(
    store,
    new PersonalLocalModelAccessPolicy(store),
    principal,
    bound.modelCatalogId ?? bound.identifier,
    bound.routeProtocol
  );
  if (binding.model.id !== bound.modelCatalogId) throw Error('data_generation_model_unavailable');
  return dataGenerationBody({
    protocol: bound.routeProtocol,
    capabilities: modelParameterCapabilities(
      binding,
      bound.routeProtocol,
      !!bound.parameterProfileDigest
    ),
    ...(bound.parameterProfileDigest ? { profileDigest: bound.parameterProfileDigest } : {}),
    selections: bound.parameters,
    body
  });
}

/** Reuse catalog parameter semantics without inventing provider/model-name special cases. */
export function dataGenerationBody(input: {
  protocol: string;
  capabilities: unknown;
  profileDigest?: string;
  selections?: Parameters<typeof compileModelParameters>[0]['selections'];
  body: Record<string, unknown>;
}) {
  const profile = parameterProfileOf(input.protocol, input.capabilities);
  if (parameterProfileDigest(profile) !== input.profileDigest)
    throw Error('data_model_parameter_profile_drift');
  const url = 'https://model.invalid/';
  const compiled = compileModelParameters({
    protocol: input.protocol,
    profile,
    ...(input.selections ? { selections: input.selections } : {}),
    body: input.body,
    headers: {},
    url
  });
  if (Object.keys(compiled.headers).length || compiled.url !== url)
    throw Error('data_model_parameter_transport_unsupported');
  return compiled.body;
}

const localBudgets = new WeakMap<SqliteDatabase, GoalModelBudgetResolver>();
export function configureLocalModelBudget(
  db: SqliteDatabase,
  resolve: GoalModelBudgetResolver
): void {
  localBudgets.set(db, resolve);
}

const localTransports = new WeakMap<SqliteDatabase, typeof fetch>();
/** Only the trusted personal host supplies this capability; request data cannot change it. */
export function configureLocalModelTransport(db: SqliteDatabase, transport: typeof fetch): void {
  localTransports.set(db, transport);
}

/** Local durable quota windows and usage traces for plugin-internal model calls.
 * The original gateway owns authorization, protocol, provider bounds and settlement. */
export async function localModelGovernance(db: SqliteDatabase) {
  const reservations = await openSqliteBudgetReservations(db);
  await db.migrate('data-model-governance', 1, [
    {
      sql: 'CREATE TABLE data_model_windows(tenant_id TEXT NOT NULL,bucket TEXT NOT NULL,count INTEGER NOT NULL,reset_at INTEGER NOT NULL,PRIMARY KEY(tenant_id,bucket))'
    },
    {
      sql: 'CREATE TABLE data_model_traces(id TEXT PRIMARY KEY,request_id TEXT NOT NULL UNIQUE,record TEXT NOT NULL)'
    }
  ]);
  const quotaGuard = new QuotaGuard({
    reservations,
    forTenant(tenantId): RateWindow {
      const window = (bucket: string, limit: number, windowMs: number, amount: number) =>
        db.coordinate(`data-quota:${tenantId}:${bucket}`, async () => {
          if (
            ![limit, windowMs].every((v) => Number.isSafeInteger(v) && v > 0) ||
            !Number.isSafeInteger(amount) ||
            amount < 0
          )
            throw new Error('invalid_quota_window');
          const now = Date.now();
          const row = (
            await db.query(
              'SELECT count,reset_at FROM data_model_windows WHERE tenant_id=? AND bucket=?',
              [tenantId, bucket]
            )
          ).rows[0];
          const active = row && Number(row.reset_at) > now;
          const count = (active ? Number(row.count) : 0) + amount;
          const resetAtMs = active ? Number(row.reset_at) : now + windowMs;
          if (amount)
            await db.query(
              'INSERT INTO data_model_windows VALUES(?,?,?,?) ON CONFLICT(tenant_id,bucket) DO UPDATE SET count=excluded.count,reset_at=excluded.reset_at',
              [tenantId, bucket, count, resetAtMs]
            );
          return {
            allowed: amount ? count <= limit : count < limit,
            remaining: Math.max(0, limit - count),
            resetAtMs,
            consumed: count
          };
        });
      return {
        consume: (bucket, limit, ms, amount = 1) => window(bucket, limit, ms, amount),
        status: (bucket, limit, ms) => window(bucket, limit, ms, 0)
      };
    }
  });
  const traceSink: TraceSink = {
    write: async (record) => {
      await db.query(
        'INSERT INTO data_model_traces VALUES(?,?,?) ON CONFLICT(request_id) DO UPDATE SET record=excluded.record',
        [newEntityId(), record.requestId, JSON.stringify(record)]
      );
    }
  };
  return {
    quotaGuard,
    traceSink,
    usageMeter: await localUsageMeter(db),
    ...(localTransports.has(db) ? { fetchImpl: localTransports.get(db)! } : {})
  };
}

export async function localDataGateway(
  db: SqliteDatabase,
  store: ModelCatalogStore,
  credentials: ProviderCredentialResolver,
  timeoutMs?: number,
  retry?: { refusedInferenceUntil: number }
): Promise<NativeModelCall> {
  configureLocalUsageLookup(
    db,
    createProviderUsageLookup(store, credentials, localTransports.get(db))
  );
  const options: Parameters<typeof createGovernedNativeModelCall>[0] = {
    graphs: await openSqliteModelGraphStore(db),
    goalBudget: (origin) => {
      const resolve = localBudgets.get(db);
      if (!resolve) throw new Error('model_budget_unavailable');
      return resolve(origin);
    },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    store,
    credentials,
    policy: new PersonalLocalModelAccessPolicy(store, async (principal) => [principal]),
    ...(await localModelGovernance(db))
  };
  const direct = createGovernedNativeModelCall(options);
  if (!retry) return direct;
  return async (input) => {
    const { request } = input;
    if (
      !request.signal ||
      !isLanguageProtocol(request.protocol) ||
      (request.operation ?? 'inference') !== 'inference' ||
      request.body instanceof FormData ||
      request.body.stream ||
      request.body.tools
    )
      return direct(input);
    request.signal.throwIfAborted();
    const windowMs = Math.ceil(retry.refusedInferenceUntil - performance.now());
    if (windowMs <= 0) throw new DOMException('Inference window exceeded', 'TimeoutError');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(windowMs)]);
    // Route fallback and refusal recovery share one limit. Only dispatch is
    // repeatable: the consumer owns the first response and any read failure.
    let retries = 0;
    const claim = () => {
      if (signal.aborted || retries >= 2) return false;
      retries++;
      return true;
    };
    const dispatch = createGovernedNativeModelCall({
      ...options,
      inferenceRetry: { claim, providerReadyAt: new Map() }
    });
    for (;;) {
      signal.throwIfAborted();
      try {
        return await dispatch({ ...input, request: { ...request, signal } });
      } catch (error) {
        if (!isTransientProviderRefusal(error) || !claim()) throw error;
        const delay = (error as { retryAfterMs?: number }).retryAfterMs ?? 0;
        if (!Number.isFinite(delay) || delay >= retry.refusedInferenceUntil - performance.now())
          throw error;
        await transientRetryDelay(retries - 1, signal, delay);
      }
    }
  };
}
