import type { SqliteDatabase } from '@keeco/storage';
import {
  externalAgentNames,
  type ExternalAgentProvider,
  type RunningAgentGroup,
  type RunningAgentsSnapshot
} from '@keeco/contracts';
import type {
  NativeAgentCatalogLinks,
  NativeRunningAgents,
  NativeRunningSession
} from '@keeco/plugins/composition/libraries/external-protocol';

type Actor = { tenantId: string; userId: string; ownerId?: string };
/** Observation is read-only. A click imports just that verified session through existing owners. */
export class LocalNativeRunningAgents {
  private readonly seen = new Map<string, { expires: number; session: NativeRunningSession }>();
  private pendingInstallScan: Promise<ExternalAgentProvider[]> | undefined;
  constructor(
    private readonly options: {
      db: SqliteDatabase;
      observer: Pick<NativeRunningAgents, 'read'>;
      links: Pick<NativeAgentCatalogLinks, 'linkObservedSession'>;
      installed: () => Promise<ExternalAgentProvider[]>;
    }
  ) {}
  private key(actor: Actor, provider: ExternalAgentProvider, ref: string) {
    return JSON.stringify([actor.tenantId, actor.userId, actor.ownerId, provider, ref]);
  }
  async read(
    actor: Actor,
    agents: RunningAgentGroup[]
  ): Promise<RunningAgentsSnapshot['originalApps']> {
    if (!actor.ownerId) return [];
    for (const [key, value] of this.seen) if (value.expires < Date.now()) this.seen.delete(key);
    // Installation paths are shared by concurrent readers; each open still checks them afresh.
    this.pendingInstallScan ??= this.options.installed().finally(() => {
      this.pendingInstallScan = undefined;
    });
    const providers = await this.pendingInstallScan;
    const observations = await Promise.all(
      providers.map((provider) => this.options.observer.read(provider))
    );
    // Managed profiles belong to their local owner, even if an original app exposes them globally.
    const managed = (
      await this.options.db.query(
        "SELECT DISTINCT provider,thread_id FROM external_agent_calls WHERE thread_id IS NOT NULL AND (owner_id<>? OR state IN ('prepared','dispatched','unknown'))",
        [actor.ownerId]
      )
    ).rows;
    const excluded = new Set(
      managed.map((call) => JSON.stringify([call.provider, call.thread_id]))
    );
    for (const observation of observations) {
      if (observation.state !== 'ready') continue;
      const sessions = observation.sessions.filter(
        (session) => !excluded.has(JSON.stringify([observation.provider, session.externalRef]))
      );
      for (const session of sessions) {
        if (this.seen.size >= 10_000) this.seen.delete(this.seen.keys().next().value!);
        this.seen.set(this.key(actor, observation.provider, session.externalRef), {
          expires: Date.now() + 120_000,
          session
        });
      }
      if (!sessions.length) continue;
      let group = agents.find((agent) => agent.key === observation.provider);
      if (!group) {
        group = {
          key: observation.provider,
          name: externalAgentNames[observation.provider],
          scope: 'local',
          taskCount: 0,
          sessions: []
        };
        agents.push(group);
      }
      group.scope = 'local';
      group.taskCount += sessions.length;
      group.sessions.push(
        ...sessions.map((session) => ({
          nativeRef: session.externalRef,
          title: session.title,
          taskCount: 1
        }))
      );
    }
    agents.sort((a, b) => b.taskCount - a.taskCount || a.name.localeCompare(b.name));
    return observations.map(({ provider, state, coverage }) => ({
      provider,
      state,
      ...(coverage ? { coverage } : {})
    }));
  }
  async open(actor: Actor, provider: ExternalAgentProvider, ref: string) {
    if (!actor.ownerId || !(await this.options.installed()).includes(provider)) return undefined;
    const observed = this.seen.get(this.key(actor, provider, ref));
    if (!observed || observed.expires < Date.now()) return undefined;
    return this.options.links.linkObservedSession(actor, provider, observed.session);
  }
}
