import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type {
  ExternalAgentProvider,
  NativeAgentSource,
  NativeAgentHistory
} from '@keeco/contracts';
import type {
  ProjectActor,
  ProjectRepository,
  SessionStore,
  SessionSqliteDatabase
} from '../sessions/index.js';
import type { DesktopExternalAgentLibrary } from './library.js';

type Actor = ProjectActor;
const keyOf = (provider: string, ref: string) =>
  `native-agent:${createHash('sha256')
    .update(JSON.stringify([provider, 'session', ref]))
    .digest('hex')}`;

export function supportsNativeSessionResume(provider: string) {
  return (
    process.platform === 'darwin' &&
    ['workbuddy', 'codex', 'deepseek-harness', 'hermes-agent', 'openclaw', 'cursor'].includes(
      provider
    )
  );
}

/** Recoverable links for individual original-app sessions. */
export class NativeAgentCatalogLinks {
  private readonly histories = new Map<
    string,
    { expires: number; value: Promise<NativeAgentHistory> }
  >();
  // One collector per owned session: a slow old snapshot cannot overtake a new read.
  private readonly collecting = new Map<string, Promise<NativeAgentHistory>>();
  private readonly previous = new Map<string, NativeAgentHistory>();
  constructor(
    private readonly db: SessionSqliteDatabase,
    private readonly projects: ProjectRepository,
    private readonly sessions: SessionStore,
    private readonly workspaceId: string,
    private readonly library: Pick<DesktopExternalAgentLibrary, 'history'>,
    private readonly ownedTurns?: (
      provider: ExternalAgentProvider,
      sessionId: string,
      ref: string
    ) => Promise<string[]>,
    private readonly projectHistory?: (
      actor: Actor,
      sessionId: string,
      history: NativeAgentHistory
    ) => Promise<boolean>
  ) {}

  async history(
    actor: Actor,
    sessionId: string,
    refresh = false
  ): Promise<NativeAgentHistory | undefined> {
    // Never accepts a client-supplied native ID. Caller has also checked session readership.
    const source = (await this.sources(actor, 'session', [sessionId]))[sessionId];
    if (!source?.sessionRef) return undefined;
    const replaySnapshot = [
      'workbuddy',
      'deepseek-harness',
      'hermes-agent',
      'openclaw',
      'cursor'
    ].includes(source.provider);
    if (replaySnapshot) {
      const saved = (
        await this.db.query(
          'SELECT value FROM native_agent_history WHERE tenant_id=? AND owner_user_id=? AND session_id=? AND frozen=1',
          [actor.tenantId, actor.userId, sessionId]
        )
      ).rows[0];
      if (saved) return JSON.parse(String(saved.value)) as NativeAgentHistory;
    }
    const omitTurns =
      (await this.ownedTurns?.(source.provider, sessionId, source.sessionRef)) ?? [];
    const key = JSON.stringify([actor.tenantId, actor.userId, sessionId, omitTurns]);
    const collectorKey = JSON.stringify([actor.tenantId, actor.userId, sessionId]);
    const inFlight = this.collecting.get(collectorKey);
    if (inFlight) return inFlight;
    const cached = this.histories.get(key);
    if (!refresh && cached && cached.expires > Date.now()) return cached.value;
    for (const [key, entry] of this.histories)
      if (entry.expires <= Date.now()) this.histories.delete(key);
    if (this.histories.size >= 8) this.histories.delete(this.histories.keys().next().value!);
    const value = this.library
      .history(source.provider, source.sessionRef, omitTurns)
      .then(async (history) => {
        const nowOwned = new Set(
          (await this.ownedTurns?.(source.provider, sessionId, source.sessionRef!)) ?? []
        );
        if (history.activities)
          history = {
            ...history,
            activities: history.activities.filter((item) => !nowOwned.has(item.turnId))
          };
        if (history.state !== 'ready') {
          let prior = this.previous.get(key);
          if (!prior) {
            const saved = (
              await this.db.query(
                'SELECT value FROM native_agent_history WHERE tenant_id=? AND owner_user_id=? AND session_id=?',
                [actor.tenantId, actor.userId, sessionId]
              )
            ).rows[0];
            if (saved) prior = JSON.parse(String(saved.value)) as NativeAgentHistory;
          }
          if (prior?.observation) {
            history = {
              ...prior,
              state: history.state,
              observation: { ...prior.observation, state: 'unavailable', refreshAfterMs: 10000 },
              activities: (prior.activities ?? [])
                .filter((activity) => !nowOwned.has(activity.turnId))
                .map((activity) =>
                  activity.kind === 'turn' ? { ...activity, observation: 'unavailable' } : activity
                )
            };
            await this.projectHistory?.(actor, sessionId, history);
          }
        } else {
          if (this.previous.size >= 8) this.previous.delete(this.previous.keys().next().value!);
          this.previous.set(key, history);
          // Preserve the last successful observation across host restart. A failed
          // read must retain content while marking freshness unknown, even before
          // this plugin instance has observed a successful protocol response.
          await this.db.query(
            `INSERT INTO native_agent_history (tenant_id,owner_user_id,session_id,value)
           VALUES(?,?,?,?) ON CONFLICT(tenant_id,owner_user_id,session_id)
           DO UPDATE SET value=excluded.value WHERE native_agent_history.frozen=0
           AND native_agent_history.value<>excluded.value`,
            [actor.tenantId, actor.userId, sessionId, JSON.stringify(history)]
          );
        }
        // ACP replay has no durable per-message IDs. Keep the imported prefix in
        // the session owner's database before KeeCo dispatches a continuation;
        // subsequent native replay must not duplicate KeeCo's own run messages.
        if (replaySnapshot && history.state === 'ready') {
          const saved = (
            await this.db.query(
              'SELECT value FROM native_agent_history WHERE tenant_id=? AND owner_user_id=? AND session_id=?',
              [actor.tenantId, actor.userId, sessionId]
            )
          ).rows[0];
          return JSON.parse(String(saved!.value)) as NativeAgentHistory;
        }
        if (
          history.state === 'ready' &&
          history.activities &&
          (await this.projectHistory?.(actor, sessionId, history))
        )
          return { ...history, projected: true };
        return history;
      })
      .finally(() => this.collecting.delete(collectorKey));
    this.collecting.set(collectorKey, value);
    this.histories.set(key, { expires: Number.POSITIVE_INFINITY, value });
    void value.then(
      (history) => {
        if (this.histories.get(key)?.value === value)
          this.histories.set(key, {
            expires: Date.now() + (history.observation?.refreshAfterMs ?? 15000),
            value
          });
      },
      () => this.histories.delete(key)
    );
    return value;
  }

  async freezeHistory(actor: Actor, sessionId: string) {
    const history = await this.history(actor, sessionId, true);
    if (history?.state !== 'ready') throw new Error('native_history_unavailable');
    await this.db.query(
      'UPDATE native_agent_history SET frozen=1 WHERE tenant_id=? AND owner_user_id=? AND session_id=?',
      [actor.tenantId, actor.userId, sessionId]
    );
  }

  async initialize() {
    const historyVersion = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'native_agent_history'
        ])
      ).rows[0]?.version ?? 0
    );
    if (historyVersion < 1)
      await this.db.migrate('native_agent_history', 1, [
        {
          sql: `CREATE TABLE native_agent_history (
      tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      value TEXT NOT NULL, PRIMARY KEY(tenant_id,owner_user_id,session_id)
    )`
        }
      ]);
    await this.db.migrate('native_agent_history', 2, [
      {
        sql: 'ALTER TABLE native_agent_history ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0'
      }
    ]);
    const linksVersion = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'native_agent_catalog_links'
        ])
      ).rows[0]?.version ?? 0
    );
    if (linksVersion < 2)
      await this.db.migrate('native_agent_catalog_links', 1, [
        {
          sql: `CREATE TABLE native_agent_catalog_links (
        tenant_id TEXT NOT NULL, owner_user_id TEXT NOT NULL, provider TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('project','session')), external_ref TEXT NOT NULL,
        entity_id TEXT, title TEXT NOT NULL, project_path TEXT, source_updated_at TEXT,
        PRIMARY KEY(tenant_id,owner_user_id,provider,kind,external_ref),
        UNIQUE(tenant_id,owner_user_id,kind,entity_id)
      )`
        }
      ]);
    // Keep existing IDs and direct links. The Session and Project owners
    // include these rows in discovery when they have KeeCo activity.
    await this.db.migrate('native_agent_catalog_links', 2, [
      {
        sql: `UPDATE sessions SET external_history=1 WHERE owner_type='human' AND EXISTS (
          SELECT 1 FROM native_agent_catalog_links l WHERE l.kind='session' AND l.entity_id=sessions.id
          AND l.tenant_id=sessions.tenant_id AND l.owner_user_id=sessions.owner_id)`
      },
      {
        sql: `UPDATE projects SET external_history=1 WHERE EXISTS (
          SELECT 1 FROM native_agent_catalog_links l WHERE l.kind='project' AND l.entity_id=projects.id
          AND l.tenant_id=projects.tenant_id AND l.owner_user_id=projects.owner_user_id)`
      }
    ]);
  }

  async sources(actor: Actor, kind: 'project' | 'session', ids: readonly string[]) {
    if (!ids.length) return {} as Record<string, NativeAgentSource>;
    const rows = (
      await this.db.query(
        `SELECT entity_id,provider,project_path,external_ref FROM native_agent_catalog_links
       WHERE tenant_id=? AND owner_user_id=? AND kind=? AND entity_id IN (${ids.map(() => '?').join(',')})`,
        [actor.tenantId, actor.userId, kind, ...ids]
      )
    ).rows;
    return Object.fromEntries(
      rows.map((row) => [
        String(row.entity_id),
        {
          provider: String(row.provider) as ExternalAgentProvider,
          resumeSupported: supportsNativeSessionResume(String(row.provider)) && !!row.project_path,
          projectPath: row.project_path === null ? null : String(row.project_path),
          ...(kind === 'session' ? { sessionRef: String(row.external_ref) } : {})
        }
      ])
    ) as Record<string, NativeAgentSource>;
  }

  /** Only trusted, live protocol observations enter here; never arbitrary browser references. */
  async linkObservedSession(
    actor: Actor,
    provider: ExternalAgentProvider,
    session: {
      externalRef: string;
      title: string;
      projectPath: string | null;
      updatedAt?: string | null;
    }
  ): Promise<string> {
    await this.projects.list(actor);
    return this.db.coordinate(
      `native-catalog:${actor.tenantId}:${actor.userId}:${provider}`,
      async () => {
        return this.link(actor, provider, session);
      }
    );
  }

  private async link(
    actor: Actor,
    provider: ExternalAgentProvider,
    {
      externalRef,
      title,
      projectPath,
      updatedAt
    }: Parameters<NativeAgentCatalogLinks['linkObservedSession']>[2]
  ): Promise<string> {
    const keys = [actor.tenantId, actor.userId, provider, 'session', externalRef];
    // Freeze the creation payload before crossing owner boundaries. A crash or
    // retry uses the same command and payload even if native titles later change.
    await this.db.query(
      `INSERT INTO native_agent_catalog_links
       (tenant_id,owner_user_id,provider,kind,external_ref,title,project_path,source_updated_at)
       VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      [...keys, title.slice(0, 300), projectPath, updatedAt ?? null]
    );
    const row = (
      await this.db.query(
        'SELECT * FROM native_agent_catalog_links WHERE tenant_id=? AND owner_user_id=? AND provider=? AND kind=? AND external_ref=?',
        keys
      )
    ).rows[0]!;
    if (row.entity_id) return String(row.entity_id);
    // A pending legacy sync may already have created the session. Preserve
    // its command payload and parent so the retry can recover that same ID.
    const parent = row.project_path
      ? (
          await this.db.query(
            `SELECT entity_id FROM native_agent_catalog_links
             WHERE tenant_id=? AND owner_user_id=? AND provider=? AND kind='project' AND external_ref=?`,
            [actor.tenantId, actor.userId, provider, row.project_path]
          )
        ).rows[0]
      : undefined;
    const projectId = parent?.entity_id ? String(parent.entity_id) : undefined;
    const session = await this.sessions.createSession({
      sessionId: newEntityId(),
      tenantId: actor.tenantId,
      workspaceId: this.workspaceId,
      ownerType: 'human',
      ownerId: actor.userId,
      title: String(row.title),
      now: new Date(typeof row.source_updated_at === 'string' ? row.source_updated_at : Date.now()),
      management: {
        commandKey: keyOf(provider, externalRef),
        externalHistory: true,
        ...(projectId ? { projectId } : {})
      }
    });
    // Also cover a recovered creation whose original write predates the flag.
    await this.db.transaction([
      {
        sql: "UPDATE sessions SET external_history=1 WHERE id=? AND tenant_id=? AND owner_type='human' AND owner_id=? AND external_history=0",
        params: [session.id, actor.tenantId, actor.userId]
      },
      {
        sql: `UPDATE native_agent_catalog_links SET entity_id=?
         WHERE tenant_id=? AND owner_user_id=? AND provider=? AND kind=? AND external_ref=?`,
        params: [session.id, ...keys]
      }
    ]);
    return session.id;
  }
}
