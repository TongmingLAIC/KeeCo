import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  AutomationDispatcher,
  type AutomationExecutionPort,
  type AutomationRunSettled
} from './dispatcher.js';
import { sessionPluginSelectionKey, type SessionPluginSelection } from '@keeco/contracts';
import type { AutomationResourceChoice, AutomationResourceRef } from './contracts/index.js';
import { canScheduleOnce } from './contracts/schedule.js';
import { shouldStopRuns } from './schedule-edit.js';
import type { AutomationStore, AutomationTaskFilter } from './store-port.js';
import {
  applyCommand,
  AutomationError,
  type AutomationWriteGuard,
  type AutomationActor,
  type TaskCommand,
  type TaskDefinition
} from './types.js';

export interface AutomationResourceProvider {
  key: string;
  list(
    actor: AutomationActor
  ): Promise<Array<{ id: string; name: string; selection: SessionPluginSelection }>>;
}
export interface AutomationChangeSource {
  /** Versioned protocol key, never a data entity ID. */
  key: string;
  read(actor: AutomationActor, resource: string, signal: AbortSignal): Promise<string>;
}

export interface AutomationPluginOptions {
  authorize?: (actor: AutomationActor, definition: TaskDefinition) => Promise<void>;
  store: AutomationStore;
  execution: AutomationExecutionPort;
  /** Base poll interval in ms. When omitted alongside `idleMaxTickMs`, idle backoff scales up to `idleMaxTickMs` (15000ms); passing `tickMs` without `idleMaxTickMs` keeps fixed `tickMs` cadence. */
  tickMs?: number;
  /** Maximum idle backoff interval in ms (defaults to 15000 when `tickMs` is omitted, or `tickMs` otherwise). */
  idleMaxTickMs?: number;
  batchSize?: number;
  /** An application worker can drive bounded passes in its own dispatch loop. */
  autoPoll?: boolean;
  now?: () => Date;
  onError?: (error: unknown) => void;
  /**
   * 2026-11 automation design「完成后通知」: invoked best-effort after a run
   * settles when the occurrence opted in via `notifyOnCompletion`. The sink
   * owns delivery (in-app notifications); errors never fail the run.
   */
  onRunSettled?: (settled: AutomationRunSettled) => void | Promise<void>;
}
declare module '@keeco/cordis' {
  interface Context {
    automation: AutomationHost;
  }
}

/** The composition root drains this service before closing its storage. */
export class AutomationHost extends Service {
  private readonly now: () => Date;
  private readonly authorize: AutomationPluginOptions['authorize'];
  private readonly store: AutomationStore;
  private readonly dispatcher: AutomationDispatcher;
  private readonly execution: AutomationExecutionPort;
  private readonly operations = new Set<Promise<unknown>>();
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private readonly sources = new Map<
    string,
    { source: AutomationChangeSource; lifetime: AbortController }
  >();
  private readonly lifetime = new AbortController();
  private checking: Promise<void> | undefined;
  private nextCheck = 0;
  private afterWatch = '';
  private hasWatchedTasks = true;
  private lastWatchTriggered = false;
  private readonly wakeListeners = new Set<() => void>();
  private readonly reviewSources = new Set<() => void>();

  /** Wake host-managed, tool-free reviews on the automation clock without blocking dispatch. */
  registerOwnerReviewPump(wake: () => void) {
    return this.ctx.effect(() => {
      this.reviewSources.add(wake);
      this.notifyWake();
      return () => {
        this.reviewSources.delete(wake);
      };
    });
  }
  private readonly watchState = new Map<
    string,
    { status: 'waiting' | 'unavailable'; checkedAt: string }
  >();
  released = false;
  get available() {
    return !this.closing;
  }
  get hadActivity(): boolean {
    return this.dispatcher.hadActivity || this.lastWatchTriggered;
  }
  onWake(listener: () => void): () => void {
    this.wakeListeners.add(listener);
    return () => {
      this.wakeListeners.delete(listener);
    };
  }
  private notifyWake(): void {
    for (const listener of [...this.wakeListeners]) {
      try {
        listener();
      } catch {
        /* listener isolation */
      }
    }
  }

  constructor(ctx: Context, options: AutomationPluginOptions) {
    super(ctx, 'automation');
    this.authorize = options.authorize;
    this.now = options.now ?? (() => new Date());
    if (!options.store) throw new Error('Automation requires a storage authority');
    this.store = options.store;
    this.execution = options.execution;
    this.dispatcher = new AutomationDispatcher(this.store, options.execution, {
      ...(options.batchSize === undefined ? {} : { batchSize: options.batchSize }),
      ...(options.onRunSettled ? { onRunSettled: options.onRunSettled } : {})
    });
  }
  private enter<T>(call: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error('Automation service is closed'));
    const operation = Promise.resolve().then(call);
    this.operations.add(operation);
    void operation.finally(() => this.operations.delete(operation)).catch(() => {});
    return operation;
  }
  /**
   * B08: propagate a pause/delete to this task's in-flight admitted
   * occurrences. Each native Run is canceled through the execution authority
   * (a port without a cancel hook is an honest no-op — the occurrence stays
   * recoverable, never a fake "stopped"), and only a durably recorded stop
   * settles the occurrence, without stealing a live worker's lease. Never
   * throws: the pause/delete is already committed, and one occurrence's
   * propagation failure must not fail it.
   */
  private async cancelInFlight(
    actor: AutomationActor,
    taskId: string,
    reason: string
  ): Promise<number> {
    try {
      let canceled = 0;
      for (const run of await this.store.inFlight(actor, taskId)) {
        try {
          if (!this.execution.cancel) continue;
          const outcome = await this.execution.cancel(run);
          // 'missing' → no native Run to cancel; 'terminal' → it finished on
          // its own; both stay untouched and converge through the normal loop.
          if (outcome === 'missing' || outcome === 'terminal') continue;
          await this.store.settleCanceling(run.id, reason);
          canceled += 1;
        } catch {
          /* This occurrence keeps its status and converges on its own. */
        }
      }
      return canceled;
    } catch {
      return 0;
    }
  }
  list(
    actor: AutomationActor,
    limit?: number,
    includePaused?: boolean,
    filter?: AutomationTaskFilter
  ) {
    return this.enter(async () =>
      (await this.store.list(actor, limit, includePaused, filter)).map((task) => ({
        ...task,
        ...(task.schedule.kind === 'change'
          ? { observation: this.watchState.get(task.id) ?? { status: 'checking' } }
          : {})
      }))
    );
  }
  private readonly resourceProviders = new Map<string, AutomationResourceProvider>();

  registerResourceProvider(provider: AutomationResourceProvider) {
    if (this.resourceProviders.has(provider.key))
      throw new Error('automation_resource_provider_registered');
    return this.ctx.effect(() => {
      this.resourceProviders.set(provider.key, provider);
      return () => {
        this.resourceProviders.delete(provider.key);
      };
    });
  }

  async listResources(actor: AutomationActor): Promise<AutomationResourceChoice[]> {
    const groups = await Promise.all(
      [...this.resourceProviders.values()].map(async (provider) => {
        const rows = await provider.list(actor);
        return this.resourceProviders.get(provider.key) === provider
          ? rows.map(({ id, name }) => ({ ref: { provider: provider.key, id }, name }))
          : [];
      })
    );
    return groups.flat();
  }

  async selectResources(actor: AutomationActor, refs: AutomationResourceRef[]) {
    const selections: SessionPluginSelection[] = [];
    const keys = new Set<string>();
    for (const ref of refs) {
      const provider = this.resourceProviders.get(ref.provider);
      const row = (await provider?.list(actor))?.find((item) => item.id === ref.id);
      if (!row || this.resourceProviders.get(ref.provider) !== provider)
        throw new AutomationError(
          'automation_resource_unavailable',
          409,
          '插件方案不可用，请检查插件和方案。'
        );
      const key = sessionPluginSelectionKey(row.selection);
      if (keys.has(key))
        throw new AutomationError(
          'automation_resource_conflict',
          422,
          '同一插件每次只能使用一个方案。'
        );
      keys.add(key);
      selections.push(row.selection);
    }
    return selections;
  }

  registerChangeSource(source: AutomationChangeSource) {
    if (this.sources.has(source.key)) throw new Error('automation_source_registered');
    const entry = { source, lifetime: new AbortController() };
    return this.ctx.effect(() => {
      this.sources.set(source.key, entry);
      this.hasWatchedTasks = true;
      this.nextCheck = 0;
      this.notifyWake();
      return () => {
        entry.lifetime.abort(new Error('automation_source_unloaded'));
        this.sources.delete(source.key);
      };
    });
  }
  private async readChange(actor: AutomationActor, source: string, resource: string) {
    const entry = this.sources.get(source);
    if (!entry) throw new AutomationError('automation_source_unavailable', 409, '变更来源不可用。');
    const signal = AbortSignal.any([
      this.lifetime.signal,
      entry.lifetime.signal,
      AbortSignal.timeout(5000)
    ]);
    signal.throwIfAborted();
    let aborted: (() => void) | undefined;
    try {
      const cursor = await Promise.race([
        entry.source.read(actor, resource, signal),
        new Promise<never>((_, reject) => {
          aborted = () => reject(signal.reason);
          signal.addEventListener('abort', aborted, { once: true });
        })
      ]);
      signal.throwIfAborted();
      if (typeof cursor !== 'string' || !cursor || cursor.length > 1024)
        throw new Error('automation_source_invalid_cursor');
      return cursor;
    } finally {
      if (aborted) signal.removeEventListener('abort', aborted);
    }
  }
  get(actor: AutomationActor, taskId: string) {
    return this.enter(() => this.store.get(actor, taskId));
  }
  findWrite(actor: AutomationActor, key: string) {
    return this.enter(() => this.store.findWrite(actor, key));
  }
  provisionOwnerReview(actor: AutomationActor, command: TaskCommand) {
    return this.enter(async () => {
      const key = command.idempotencyKey;
      if (!key || command.deliveryPolicy !== 'owner_review')
        throw new AutomationError('automation_delivery_conflict', 422, '自动化初始化参数不合法。');

      const definition = applyCommand(command);
      if (definition.deliveryPolicy !== 'owner_review' || !definition.targetSessionId)
        throw new AutomationError('automation_delivery_conflict', 422, '自动化初始化参数不合法。');
      try {
        if (await this.store.findWrite(actor, key)) return;
        await this.store.write(actor, command);
      } catch (error) {
        if (!(error instanceof AutomationError) || error.status !== 404) throw error;
      }
      this.hasWatchedTasks = true;
      this.nextCheck = 0;
      this.notifyWake();
    });
  }
  write(actor: AutomationActor, input: TaskCommand, taskId?: string, guard?: AutomationWriteGuard) {
    return this.enter(async () => {
      const current = taskId ? await this.store.get(actor, taskId) : undefined;
      const definition = applyCommand(input, current ?? undefined);
      if (definition.enabled) {
        const recorded = input.idempotencyKey
          ? await this.store.findWrite(actor, input.idempotencyKey)
          : null;
        if (
          !recorded &&
          definition.schedule.kind === 'once' &&
          !canScheduleOnce(
            definition.schedule.runAt,
            this.now().getTime(),
            current?.enabled && current.schedule.kind === 'once' ? current.nextDueAt : null
          )
        ) {
          throw new AutomationError(
            'automation_schedule_exhausted',
            409,
            '单次执行时间已过，请设置新的时间。'
          );
        }
        if (definition.deliveryPolicy !== 'owner_review') await this.authorize?.(actor, definition);
      }
      if (definition.schedule.kind === 'change' && definition.enabled) {
        const { source, resource } = definition.schedule;
        const cursor = await this.readChange(actor, source!, resource!);
        const replay =
          !current && input.idempotencyKey
            ? await this.store.findWrite(actor, input.idempotencyKey)
            : null;
        const old = current?.schedule ?? replay?.schedule;
        const initialCursor =
          old?.kind === 'change' && old.source === source && old.resource === resource
            ? (old.initialCursor ?? cursor)
            : cursor;
        input = {
          ...input,
          schedule: { ...definition.schedule, initialCursor },
          ...(taskId && input.patchFields
            ? { patchFields: [...new Set([...input.patchFields, 'schedule' as const])] }
            : {})
        };
      }
      const task = await this.store.write(actor, input, taskId, guard);
      if (task.schedule.kind === 'change') {
        this.hasWatchedTasks = true;
        this.nextCheck = 0;
      }
      this.notifyWake();
      if (taskId && shouldStopRuns(task, input))
        await this.cancelInFlight(actor, taskId, 'task_paused');
      return task;
    });
  }
  setEnabled(
    actor: AutomationActor,
    taskId: string,
    enabled: boolean,
    guard: Pick<TaskCommand, 'expectedDefinitionDigest' | 'idempotencyKey'> = {}
  ) {
    return this.write(actor, { ...guard, enabled, patchFields: ['enabled'] }, taskId);
  }
  delete(actor: AutomationActor, taskId: string, expectedDefinitionDigest?: string) {
    return this.enter(async () => {
      await this.store.delete(actor, taskId, expectedDefinitionDigest);
      this.notifyWake();
      return this.cancelInFlight(actor, taskId, 'task_deleted');
    });
  }
  listRuns(actor: AutomationActor, taskId?: string, limit?: number, runId?: string) {
    return this.enter(() => this.store.listRuns(actor, taskId, limit, runId));
  }
  nextWorkDelayMs(scope: 'all' | 'future' = 'all'): Promise<number | null> {
    return this.enter(async () => {
      let minDelay: number | null = null;
      const after = scope === 'future' ? this.now().getTime() : undefined;
      const storeNextAt = await this.store.nextWorkAt?.(after);
      if (storeNextAt !== null && storeNextAt !== undefined && Number.isFinite(storeNextAt)) {
        const remaining = storeNextAt - this.now().getTime();
        minDelay = remaining > 0 ? remaining : 0;
      }
      if (this.hasWatchedTasks && this.nextCheck > 0) {
        const watchDelay = Math.max(0, this.nextCheck - Date.now());
        minDelay = minDelay === null ? watchDelay : Math.min(minDelay, watchDelay);
      }
      return minDelay;
    });
  }
  runOnce() {
    return this.enter(async () => {
      this.lastWatchTriggered = false;
      for (const wake of this.reviewSources) wake();
      if (Date.now() >= this.nextCheck && !this.checking) {
        this.nextCheck = Date.now() + 30_000;
        this.checking = (async () => {
          const fromHead = this.afterWatch === '';
          const tasks = await this.store.watched(200, this.afterWatch);
          if (fromHead) this.hasWatchedTasks = tasks.length > 0;
          this.afterWatch = tasks.length === 200 ? tasks.at(-1)!.id : '';
          const cursors = new Map<string, Promise<string>>();
          for (const task of tasks) {
            if (this.lifetime.signal.aborted) break;
            try {
              const { source, resource } = task.schedule;
              const key = JSON.stringify([task.tenantId, task.ownerUserId, source, resource]);
              let reading = cursors.get(key);
              if (!reading) {
                reading = this.readChange(
                  { tenantId: task.tenantId, userId: task.ownerUserId },
                  source!,
                  resource!
                );
                cursors.set(key, reading);
              }
              const cursor = await reading;
              if (await this.store.observeChange(task, cursor)) this.lastWatchTriggered = true;
              this.watchState.set(task.id, {
                status: 'waiting',
                checkedAt: new Date().toISOString()
              });
            } catch {
              this.watchState.set(task.id, {
                status: 'unavailable',
                checkedAt: new Date().toISOString()
              });
            }
          }
        })().finally(() => {
          this.checking = undefined;
        });
      }
      await this.checking;
      return this.dispatcher.runOnce();
    });
  }
  close(): Promise<void> {
    this.closing = true;
    this.lifetime.abort(new Error('automation_closed'));
    const dispatcherClosed = this.dispatcher.close();
    this.closePromise ??= (async () => {
      // Settled requests (including refusals) no longer own database work.
      await Promise.allSettled([...this.operations, dispatcherClosed]);
      this.released = true;
    })();
    return this.closePromise;
  }
}

export function createAutomationPlugin(options: AutomationPluginOptions): Plugin.Object {
  const tickMs = options.tickMs ?? 2000;
  if (!Number.isInteger(tickMs) || tickMs < 10 || tickMs > 60_000)
    throw new Error('Invalid automation poll interval');
  const maxTickMs =
    options.idleMaxTickMs !== undefined
      ? options.idleMaxTickMs
      : options.tickMs === undefined
        ? 15_000
        : tickMs;
  if (!Number.isInteger(maxTickMs) || maxTickMs < tickMs || maxTickMs > 86_400_000)
    throw new Error('Invalid automation max poll interval');
  return {
    name: 'keeco-automation',
    apply(ctx) {
      const service = new AutomationHost(ctx, options);
      ctx.effect(() => {
        if (options.autoPoll === false) {
          return async () => {
            await service.close();
          };
        }
        let closed = false;
        let activePass: Promise<unknown> | undefined;
        let wakeRequested = false;
        let wakeVersion = 0;
        let delayMs = tickMs;
        let overdueRetries = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let scheduledAt: number | undefined;
        const scheduleDelay = (ms: number) => {
          if (closed) return;
          const bounded = Math.max(0, Math.ceil(ms));
          const targetAt = Date.now() + bounded;
          if (timer && scheduledAt !== undefined && scheduledAt <= targetAt) return;
          if (timer) clearTimeout(timer);
          scheduledAt = targetAt;
          timer = setTimeout(() => {
            timer = undefined;
            scheduledAt = undefined;
            run();
          }, bounded);
          timer.unref();
        };
        const run = () => {
          if (closed || activePass) return;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
            scheduledAt = undefined;
          }
          const epoch = wakeVersion;
          let failed = false;
          let runImmediately = false;
          const currentPass = (async () => {
            try {
              await service.runOnce();
            } catch (error) {
              failed = true;
              try {
                options.onError?.(error);
              } catch {
                // Reporter failure must not stop automation loop scheduling.
              }
            }
            if (closed) return;
            if (wakeRequested) {
              wakeRequested = false;
              delayMs = tickMs;
              overdueRetries = 0;
              runImmediately = true;
              return;
            }
            if (!failed && service.hadActivity) {
              delayMs = tickMs;
              overdueRetries = 0;
              scheduleDelay(tickMs);
              return;
            }
            const next = delayMs;
            delayMs = Math.min(maxTickMs, delayMs * 2);
            const dueDelayMs = await service.nextWorkDelayMs().catch(() => null);
            if (closed) return;
            if (wakeRequested || wakeVersion !== epoch) {
              wakeRequested = false;
              delayMs = tickMs;
              overdueRetries = 0;
              runImmediately = true;
              return;
            }
            if (dueDelayMs === 0) {
              if (overdueRetries === 0) {
                overdueRetries = 1;
                scheduleDelay(Math.min(next, tickMs, 100));
                return;
              }
              const futureDelayMs = await service.nextWorkDelayMs('future').catch(() => null);
              if (closed) return;
              if (wakeRequested || wakeVersion !== epoch) {
                wakeRequested = false;
                delayMs = tickMs;
                overdueRetries = 0;
                runImmediately = true;
                return;
              }
              scheduleDelay(
                futureDelayMs === null ? next : Math.min(next, Math.max(10, futureDelayMs))
              );
              return;
            }
            overdueRetries = 0;
            scheduleDelay(dueDelayMs === null ? next : Math.min(next, dueDelayMs));
          })().finally(() => {
            if (activePass === currentPass) activePass = undefined;
            if (!closed && (runImmediately || wakeRequested)) {
              wakeRequested = false;
              delayMs = tickMs;
              overdueRetries = 0;
              run();
            }
          });
          activePass = currentPass;
        };
        const unsubscribe = service.onWake(() => {
          if (closed) return;
          wakeVersion += 1;
          delayMs = tickMs;
          if (activePass) {
            wakeRequested = true;
            return;
          }
          run();
        });
        scheduleDelay(tickMs);
        return async () => {
          closed = true;
          unsubscribe();
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
            scheduledAt = undefined;
          }
          await Promise.allSettled([activePass, service.close()]);
        };
      }, 'keeco-automation-work');
    }
  };
}
