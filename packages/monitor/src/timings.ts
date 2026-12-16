import { AsyncLocalStorage } from 'node:async_hooks';
import type { MonitorTiming } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { MonitorService } from './index.js';
import type { StorageEngine } from '@keeco/storage';

// A timing is observational. Never hold a run lease, inherit a tool transaction,
// or let a diagnostic write delay the next dispatch.
export function createMonitorTimingStore(engine: StorageEngine, report: (message: string) => void) {
  const detached = AsyncLocalStorage.snapshot();
  // A run removed before the flush must not discard another run's timings.
  const pending = new Map<string, MonitorTiming[]>();
  let queued = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;
  let dropped = 0;
  let closed = false;
  async function drain() {
    for (const [runId, points] of pending) {
      const batch = points.splice(0, 64);
      queued -= batch.length;
      pending.delete(runId);
      if (points.length) pending.set(runId, points);
      try {
        await engine.query(
          `INSERT INTO monitor_run_timings (id,run_id,phase,started_at,elapsed_ms,error_code,strategy_version)
           VALUES ${batch.map(() => '(?,?,?,?,?,?,?)').join(',')}`,
          batch.flatMap(({ phase, startedAt, elapsedMs, errorCode, strategyVersion }) => [
            newEntityId(),
            runId,
            phase,
            new Date(startedAt).toISOString(),
            Math.max(0, Math.round(elapsedMs)),
            errorCode && /^[a-z][a-z0-9_]{0,63}$/.test(errorCode) ? errorCode : null,
            phase === 'context' && strategyVersion && /^[\w.-]{1,96}$/.test(strategyVersion)
              ? strategyVersion
              : null
          ])
        );
      } catch {
        dropped += batch.length;
      }
    }
    if (dropped) {
      report(`Failed to retain ${dropped} execution timing(s)`);
      dropped = 0;
    }
  }
  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    return (writing ??= detached(drain).finally(() => {
      writing = undefined;
    }));
  };
  const timing = (point: MonitorTiming) => {
    if (closed) return;
    if (queued >= 4096) {
      dropped++;
      return;
    }
    const points = pending.get(point.runId) ?? [];
    points.push(point);
    pending.set(point.runId, points);
    queued++;
    timer ??= detached(() => setTimeout(() => void flush(), 100).unref());
  };
  const close = async () => {
    closed = true;
    await flush();
    if (queued) await flush();
  };
  return { timing, close };
}

export function storeMonitorTimings(engine: StorageEngine, monitor: MonitorService) {
  const store = createMonitorTimingStore(engine, (message) =>
    monitor.record({
      layer: 'L4',
      component: 'monitor',
      level: 'warn',
      name: 'timings.dropped',
      message
    })
  );
  const detach = monitor.attachTimingSink(store.timing);
  return async () => {
    detach();
    await store.close();
  };
}
