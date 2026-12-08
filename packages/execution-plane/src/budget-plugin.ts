import { Service, type Context, type Plugin } from '@keeco/cordis';
import { DEFAULT_RUN_BUDGET } from '@keeco/agent-runtime';
import { QuotaGuard, type RateWindowFactory } from '@keeco/quota';
import {
  NonModelUsageMetering,
  ResilientUsageStore,
  UsageMeter,
  UsageOutboxFlusher,
  MonthlyQuotaReconciler,
  type SqlMonthlyReconciliation,
  type UsageLookup,
  type MonthlyBudgetService,
  type NonModelUsageLedger,
  type UsageOutboxStore,
  type UsagePricingResolver,
  type UsageStore
} from '@keeco/usage';

export interface BudgetPluginOptions {
  windows: RateWindowFactory;
  /** No durable ledger means metering is unavailable, never a fake zero balance. */
  usage: {
    store: UsageStore &
      NonModelUsageLedger & {
        monthlyBudget?: MonthlyBudgetService;
        reconciliation?: SqlMonthlyReconciliation;
      };
    outbox: UsageOutboxStore;
  } | null;
  pricing?: UsagePricingResolver | null;
  onError?: (message: string) => void;
  usageLookup?: UsageLookup;
}

declare module '@keeco/cordis' {
  interface Context {
    budget: BudgetHost;
  }
}

/** Execution bounds, atomic rate admission and durable usage share one plugin owner.
 * Hard spending caps live in the governed dispatch path: the
 * provider row's spendLimitMicros caps the tenant's provider spend window,
 * charged from the metered cost only on a 'recorded' receipt outcome —
 * see createSpendCappedRecorder in model-governance.ts. Monthly user/team/tenant
 * budgets additionally reserve before dispatch and settle from durable receipts.
 */
export class BudgetHost extends Service {
  readonly defaultRunBudget = Object.freeze({ ...DEFAULT_RUN_BUDGET });
  readonly quota: QuotaGuard;
  readonly ledger: ResilientUsageStore | null;
  readonly meter: UsageMeter | null;
  readonly nonModel: NonModelUsageMetering | null;
  readonly flusher: UsageOutboxFlusher | null;
  readonly reconciler: MonthlyQuotaReconciler | null;
  private readonly pending = new Set<Promise<unknown>>();
  private closing = false;
  private closePromise: Promise<void> | null = null;
  released = false;

  constructor(ctx: Context, options: BudgetPluginOptions) {
    super(ctx, 'budget');
    const enter = <T>(work: () => Promise<T>) => this.enter(work);
    this.quota = new QuotaGuard({
      ...(options.windows.scheduler
        ? {
            scheduler: {
              enqueue: (input) => enter(() => options.windows.scheduler!.enqueue(input)),
              claim: (id) => enter(() => options.windows.scheduler!.claim(id)),
              release: (id) => enter(() => options.windows.scheduler!.release(id))
            }
          }
        : {}),
      ...(options.windows.reservations
        ? {
            reservations: {
              reserve: (input) => enter(() => options.windows.reservations!.reserve(input)),
              settle: (id, actual) => enter(() => options.windows.reservations!.settle(id, actual))
            }
          }
        : {}),
      forTenant: (tenantId) => {
        const inner = options.windows.forTenant(tenantId);
        // P12/B04: forward the read-only peek when the backend provides it
        // (the token-window pre-call gate); absent backends surface as a
        // null peek the caller diagnoses, never as a silent admission.
        // Capture the member before the callback: property-access narrowing
        // does not survive into closures, but the captured const does.
        const innerStatus = typeof inner.status === 'function' ? inner.status : undefined;
        return {
          consume: (...args) => enter(() => inner.consume(...args)),
          ...(innerStatus !== undefined
            ? {
                status: (...args: Parameters<typeof innerStatus>) =>
                  enter(() => innerStatus(...args))
              }
            : {})
        };
      }
    });
    this.ledger = options.usage
      ? new ResilientUsageStore(options.usage.store, options.usage.outbox)
      : null;
    this.meter = this.ledger
      ? new (class extends UsageMeter {
          override record(...args: Parameters<UsageMeter['record']>) {
            return enter(() => super.record(...args));
          }
        })(
          this.ledger,
          options.pricing ?? null,
          options.usage?.store.monthlyBudget ?? null,
          undefined,
          options.usage?.store.reconciliation ?? null
        )
      : null;
    this.reconciler =
      options.usage?.store.reconciliation && options.usage.store.monthlyBudget
        ? new MonthlyQuotaReconciler(
            options.usage.store.reconciliation,
            options.usage.store.monthlyBudget,
            new UsageMeter(
              options.usage.store,
              options.pricing ?? null,
              options.usage.store.monthlyBudget
            ),
            options.usageLookup,
            options.onError
          )
        : null;
    // Replay to the primary ledger: flushing back through the resilient store
    // could mark a failed/re-enqueued write delivered without a primary receipt.
    this.flusher = options.usage
      ? new UsageOutboxFlusher(options.usage.outbox, options.usage.store, {
          onError: options.onError
        })
      : null;
    this.nonModel = options.usage
      ? new NonModelUsageMetering(options.usage.store, { onError: options.onError, admit: enter })
      : null;
  }

  start(): void {
    if (this.closing) throw new Error('Budget plugin is closed');
    this.flusher?.start();
    this.nonModel?.start();
    this.reconciler?.start();
  }

  close(): Promise<void> {
    this.closing = true;
    this.flusher?.stop();
    this.nonModel?.flusher.stop();
    this.reconciler?.stop();
    this.closePromise ??= (async () => {
      await Promise.allSettled([...this.pending]);
      const results = await Promise.allSettled([
        this.flusher?.close(),
        this.nonModel?.close(),
        this.reconciler?.close()
      ]);
      const failures = results.filter((r) => r.status === 'rejected');
      if (failures.length)
        throw new AggregateError(
          failures.map((r) => r.reason),
          'Budget cleanup failed'
        );
      this.released = true;
    })();
    return this.closePromise;
  }

  private enter<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('Budget plugin is closed'));
    const task = Promise.resolve().then(work);
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => {});
    return task;
  }
}

export function createBudgetPlugin(options: BudgetPluginOptions): Plugin.Object {
  return {
    name: 'keeco-budget',
    apply(ctx) {
      const host = new BudgetHost(ctx, options);
      ctx.effect(() => () => host.close(), 'budget-metering');
      host.start();
    }
  };
}
