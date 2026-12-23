import {
  SESSION_PLUGIN_LIFECYCLE_EVENT,
  sessionPluginCheckpoint,
  sessionPluginCheckpointLimit,
  sessionPluginCheckpointsSchema,
  sessionPluginItemId,
  sessionPluginLifecycleSchema,
  type SessionPluginLifecycle
} from '@keeco/contracts';
import type { AppendEventInput, SessionStore, SessionTenantScope } from './ports.js';

/** A checkpoint before it is numbered: the writer owns the revision and the time. */
export type SessionPluginLifecycleDraft = Omit<SessionPluginLifecycle, 'revision' | 'at'>;

/** The identity and title of one plugin row a checkpoint is written for. */
export interface PluginLifecycleInstallation {
  installationId: string;
  controlVersion: number;
  pluginId: string;
  title: string;
  sourceInputSeq?: number | undefined;
}

/**
 * A lifecycle checkpoint of a plugin in one run. Its event id carries the revision, so a
 * retry of the same checkpoint replays and a later one supersedes it. The item is the one
 * the adoption fact uses: a plugin keeps a single row for the whole run.
 */
export function pluginLifecycleEvent(
  runId: string,
  lifecycle: SessionPluginLifecycle,
  title: string,
  sourceInputSeq?: number
): AppendEventInput {
  const fact = sessionPluginLifecycleSchema.parse(lifecycle);
  const eventId = `plugin:${runId}:${fact.installationId}:${fact.controlVersion}:lifecycle:${fact.revision}`;
  return {
    eventId,
    type: SESSION_PLUGIN_LIFECYCLE_EVENT,
    source: { kind: 'run', id: runId, eventId },
    actor: { type: 'service', id: 'execution-binding' },
    itemId: sessionPluginItemId(runId, fact.installationId, fact.controlVersion),
    payload: {
      runId,
      title,
      status: 'succeeded',
      ...(sourceInputSeq === undefined ? {} : { sourceInputSeq }),
      pluginLifecycle: fact
    },
    occurredAt: new Date(fact.at)
  };
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * A lifecycle checkpoint supersedes only a lower revision of the same plugin row. Any
 * other event, the adoption fact included, still folds in whatever it carries.
 */
export function stalePluginLifecycle(previous: unknown, incoming: unknown): boolean {
  if (object(incoming)?.['lastEventType'] !== SESSION_PLUGIN_LIFECYCLE_EVENT) return false;
  const prior = sessionPluginLifecycleSchema.safeParse(object(previous)?.['pluginLifecycle']);
  if (!prior.success) return false;
  const next = sessionPluginLifecycleSchema.safeParse(object(incoming)?.['pluginLifecycle']);
  return !next.success || next.data.revision <= prior.data.revision;
}

export function appendPluginLifecycleHistory(
  previous: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>
) {
  if (incoming.lastEventType !== SESSION_PLUGIN_LIFECYCLE_EVENT) return {};
  const next = sessionPluginLifecycleSchema.safeParse(incoming.pluginLifecycle);
  if (!next.success) return {};
  const history = sessionPluginCheckpointsSchema.safeParse(previous?.pluginLifecycleHistory);
  const prior = sessionPluginLifecycleSchema.safeParse(previous?.pluginLifecycle);
  const earlier = history.success
    ? history.data
    : prior.success
      ? [sessionPluginCheckpoint(prior.data)]
      : [];
  return {
    pluginLifecycleHistory: [...earlier, sessionPluginCheckpoint(next.data)].slice(
      -sessionPluginCheckpointLimit
    )
  };
}

/**
 * Each event carries a process snapshot computed from that event alone. An event that knows
 * nothing of the lifecycle a row already records must not replace the row's snapshot with its own.
 */
export function blindToPluginLifecycle(previous: unknown, incoming: unknown): boolean {
  const before = object(previous);
  const next = object(incoming);
  return (
    before?.['pluginLifecycle'] !== undefined &&
    next?.['pluginLifecycle'] === undefined &&
    next?.['conversation'] !== undefined &&
    !stalePluginLifecycle(previous, incoming)
  );
}

/** A checkpoint past which nothing but a new mount of the same installation can follow. */
export function pluginLifecycleSettled(lifecycle: SessionPluginLifecycle): boolean {
  return lifecycle.state === 'released' || lifecycle.state === 'failed';
}

type LifecycleRow = Pick<PluginLifecycleInstallation, 'installationId' | 'controlVersion'>;
type TitledLifecycleRow = LifecycleRow &
  Pick<PluginLifecycleInstallation, 'title' | 'sourceInputSeq'>;

/**
 * Numbers and writes lifecycle checkpoints. The last checkpoint is read from the event log,
 * not counted in memory nor read from the projected row: a run that resumes after a host
 * restart mounts its plugins again, and those checkpoints must follow the earlier ones even
 * before the row has caught up. Writes to one row take turns, so two mounts of the same
 * plugin never claim one revision.
 */
export class PluginLifecycleWriter {
  private readonly turns = new Map<string, Promise<unknown>>();

  constructor(
    private readonly store: Pick<SessionStore, 'appendEvents' | 'eventHead' | 'listItemEvents'>
  ) {}

  /** The last lifecycle checkpoint written for one plugin row. */
  async last(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string,
    row: LifecycleRow
  ): Promise<SessionPluginLifecycle | undefined> {
    const throughSeq = await this.store.eventHead(scope, sessionId);
    const events = await this.store.listItemEvents(
      scope,
      sessionId,
      [sessionPluginItemId(runId, row.installationId, row.controlVersion)],
      throughSeq
    );
    for (let index = events.length - 1; index >= 0; index--) {
      const lifecycle = sessionPluginLifecycleSchema.safeParse(
        object(events[index]?.payload)?.['pluginLifecycle']
      );
      if (lifecycle.success) return lifecycle.data;
    }
    return undefined;
  }

  /** Writes the next checkpoint of one plugin. Resolves once it is committed. */
  write(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string,
    installation: TitledLifecycleRow,
    draft: SessionPluginLifecycleDraft,
    at: Date
  ): Promise<boolean> {
    return this.writeNext(scope, sessionId, runId, installation, at, () => draft);
  }

  /**
   * Close the plugins of a run that ended without their release being written, as after a
   * host restart. Only rows that already record a lifecycle are touched: an older adoption
   * fact on its own states nothing about a mount, and a row already settled stays as written.
   */
  async releaseInterrupted(
    scope: SessionTenantScope,
    sessionId: string,
    input: { runId: string; installations: readonly PluginLifecycleInstallation[]; at: Date }
  ): Promise<number> {
    let closed = 0;
    for (const installation of input.installations) {
      const wrote = await this.writeNext(
        scope,
        sessionId,
        input.runId,
        installation,
        input.at,
        (prior) => {
          if (!prior || pluginLifecycleSettled(prior)) return;
          return {
            state: 'released',
            reason: 'host_restart',
            pluginId: prior.pluginId,
            installationId: prior.installationId,
            controlVersion: prior.controlVersion,
            ...(prior.packageVersion !== undefined ? { packageVersion: prior.packageVersion } : {}),
            ...(prior.product ? { product: prior.product } : {}),
            ...(prior.catalogKind ? { catalogKind: prior.catalogKind } : {}),
            dependencies: prior.dependencies.map((service) => ({ ...service, satisfied: false })),
            effects: prior.effects
          };
        }
      );
      if (wrote) closed += 1;
    }
    return closed;
  }

  private writeNext(
    scope: SessionTenantScope,
    sessionId: string,
    runId: string,
    installation: TitledLifecycleRow,
    at: Date,
    next: (prior: SessionPluginLifecycle | undefined) => SessionPluginLifecycleDraft | undefined
  ): Promise<boolean> {
    const key = JSON.stringify([
      scope.tenantId,
      sessionId,
      sessionPluginItemId(runId, installation.installationId, installation.controlVersion)
    ]);
    const turn = (this.turns.get(key) ?? Promise.resolve())
      .then(async () => {
        const prior = await this.last(scope, sessionId, runId, installation);
        const draft = next(prior);
        if (!draft) return false;
        await this.store.appendEvents(scope, sessionId, [
          pluginLifecycleEvent(
            runId,
            { ...draft, revision: (prior?.revision ?? 0) + 1, at: at.toISOString() },
            installation.title,
            installation.sourceInputSeq
          )
        ]);
        return true;
      })
      .finally(() => {
        if (this.turns.get(key) === turn) this.turns.delete(key);
      });
    this.turns.set(key, turn);
    return turn;
  }
}
