import type { Plugin } from '@keeco/cordis';
import type { AutomationActor } from '@keeco/automation';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { nonPublicAddress } from '@keeco/websearch';
import type { KnowledgeSourcePreview } from '@keeco/contracts';
import { join } from 'node:path';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  subscriptionPlanChoice,
  knowledgePlanSelection,
  knowledgeSourceImageHosts,
  subscriptionPlanFields,
  subscriptionPlanSchema,
  hostNetworkHostLimit,
  type SubscriptionPlan
} from '@keeco/contracts';
import type { SqliteDatabase, SqliteStatement, SqliteValue } from '@keeco/storage';
import { defineTable } from '@keeco/storage/driver';
import { z } from 'zod';
import type {
  LocalActor,
  LocalPluginAdmission
} from '../../../composition/local-authority-contracts.js';
import { cdnSettingsLock, cdnTable } from './cdn-settings.js';
import { latestPlanBrief, type BriefLatestSessions } from './brief-latest.js';
import { briefHistoryQuery, listBriefHistory, type BriefHistorySessions } from './brief-history.js';

type Settings = { configuration: Record<string, string> };
export class KnowledgeSubscriptionError extends Error {
  constructor(
    message: string,
    readonly statusCode: number
  ) {
    super(message);
  }
}
const sourceCatalog = z
  .array(z.object({ name: z.string().min(1).max(100), listing: z.url() }))
  .min(1)
  .max(12);
function readPlan(row: Record<string, SqliteValue>): SubscriptionPlan {
  return subscriptionPlanSchema.parse({
    ...row,
    sources: JSON.parse(String(row.sources)),
    days: Number(row.days),
    orientation: row.orientation
  });
}
const columns = 'id,name,sources,focus,days,orientation,version';
const sourceColumns = 'id,name,listing';

function readSource(row: Record<string, SqliteValue>) {
  return {
    id: String(row.id),
    name: String(row.name),
    listing: String(row.listing)
  };
}

export const knowledgeLinkeeDeliveryTable = defineTable({
  name: 'knowledge_linkee_delivery',
  columns: {
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    origin: { type: 'text' },
    installation_id: { type: 'text' },
    session_id: { type: 'text', nullable: true },
    last_edition: { type: 'text', nullable: true }
  },
  unique: [['tenant_id', 'owner_id', 'origin']]
});

export async function initializeLinkeeDelivery(db: Pick<SqliteDatabase, 'migrate'>) {
  await db.migrate('knowledge-linkee-delivery', 1, [
    {
      sql: `CREATE TABLE knowledge_linkee_delivery (
          tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, origin TEXT NOT NULL,
          installation_id TEXT NOT NULL, session_id TEXT, last_edition TEXT,
          PRIMARY KEY(tenant_id,owner_id,origin)
        )`
    }
  ]);
}

export class KnowledgeSubscriptionPlans {
  private readonly previews = new Map<string, { expires: number; imageHosts: Set<string> }>();
  /** Authorized TTS model ids; injected by the host assembly for save validation. */
  ttsModelIds: (actor: LocalActor) => Promise<string[]> = async () => [];
  /**
   * The same authorized models with the names people know them by. Tool results
   * speak in names: a person reading the conversation cannot act on a catalog id.
   */
  ttsModels: (actor: LocalActor) => Promise<{ modelId: string; name: string }[]> = async () => [];
  /**
   * Synthesizes one short utterance through the host's authorized speech route. The
   * host assembly injects it; without one no narration can be proven, so nothing is
   * marked verified and video stays gated exactly as before this hook existed.
   */
  verifyNarration: (
    actor: LocalActor,
    modelId: string,
    voice: string,
    signal: AbortSignal
  ) => Promise<{ ok: true } | { ok: false; reason: string }> = async () => ({
    ok: false,
    reason: 'app_host_speech_unavailable'
  });
  /**
   * Whether video is available right now. The host assembly injects the live
   * check (paths still present on disk); the default only reads the setting so
   * a plan store built without a host keeps its documented behaviour.
   */
  videoAvailable: () => Promise<boolean> = async () => Boolean(this.settings.configuration.ffmpeg);
  constructor(
    private db: SqliteDatabase,
    private settings: Settings,
    private plugin: LocalPluginAdmission,
    private previewSource: (
      listing: string,
      actor: LocalActor,
      check: () => Promise<void>,
      signal?: AbortSignal
    ) => Promise<KnowledgeSourcePreview>,
    private refreshCdnHosts: () => Promise<void>
  ) {}

  async initialize() {
    await initializeLinkeeDelivery(this.db);
    await this.db.migrate('knowledge-subscription-plans', 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_plans (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, sources TEXT NOT NULL,
        focus TEXT NOT NULL, version INTEGER NOT NULL, UNIQUE(owner_id,name)
      )`
      }
    ]);
    await this.db.migrate('knowledge-subscription-sources', 1, [
      {
        sql: `CREATE TABLE knowledge_subscription_sources (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, listing TEXT NOT NULL,
        UNIQUE(owner_id,name), UNIQUE(owner_id,listing)
      )`
      }
    ]);
    await this.db.migrate('knowledge-subscription-source-image-hosts', 1, [
      {
        sql: "ALTER TABLE knowledge_subscription_sources ADD COLUMN image_hosts TEXT NOT NULL DEFAULT '[]'"
      }
    ]);
    await this.db.migrate('knowledge-subscription-promote-source-image-hosts', 1, [
      {
        sql: `INSERT OR IGNORE INTO ${cdnTable}(host,source_name)
          SELECT DISTINCT lower(images.value), source.name
          FROM knowledge_subscription_sources AS source, json_each(source.image_hosts) AS images
          WHERE images.type = 'text' ORDER BY source.id`
      }
    ]);
    await this.refreshCdnHosts();
    const speechVersion = Number(
      (
        await this.db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [
          'knowledge-subscription-speech-prefs'
        ])
      ).rows[0]?.version ?? 0
    );
    // A later version must not replay an earlier step: the migrator treats that as a downgrade.
    if (speechVersion < 1)
      await this.db.migrate('knowledge-subscription-speech-prefs', 1, [
        {
          sql: `CREATE TABLE knowledge_subscription_speech_prefs (
        owner_id TEXT PRIMARY KEY, provider TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL
      )`
        }
      ]);
    if (speechVersion < 2)
      await this.db.migrate('knowledge-subscription-speech-prefs', 2, [
        {
          sql: `CREATE TABLE knowledge_subscription_speech_voices (
        owner_id TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL,
        PRIMARY KEY (owner_id, provider, model_id)
      )`
        },
        {
          sql: `INSERT INTO knowledge_subscription_speech_voices(owner_id, provider, model_id, voice)
        SELECT owner_id, provider, model_id, voice FROM knowledge_subscription_speech_prefs
        WHERE voice <> ''`
        }
      ]);
    // A saved narration is proven per model and voice, not per person: the same
    // model refuses one voice and accepts another. What someone already used before
    // verification existed stays usable, so the upgrade never blocks a working video.
    if (speechVersion < 3)
      await this.db.migrate('knowledge-subscription-speech-prefs', 3, [
        {
          sql: `CREATE TABLE knowledge_subscription_speech_verified (
        owner_id TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL,
        verified_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, model_id, voice)
      )`
        },
        {
          sql: `INSERT OR IGNORE INTO knowledge_subscription_speech_verified(owner_id, model_id, voice, verified_at)
        SELECT owner_id, model_id, voice, 0 FROM knowledge_subscription_speech_prefs
        WHERE provider = 'gateway-tts' AND model_id <> '' AND voice <> ''`
        }
      ]);
    // A model keeps every voice the person saved for it, proven or not, so one can be
    // picked again without retyping it. The single remembered voice moves in first.
    if (speechVersion < 4)
      await this.db.migrate('knowledge-subscription-speech-prefs', 4, [
        {
          sql: `CREATE TABLE knowledge_subscription_speech_voice_options (
        owner_id TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        PRIMARY KEY (owner_id, model_id, voice)
      )`
        },
        {
          sql: `INSERT OR IGNORE INTO knowledge_subscription_speech_voice_options(owner_id, model_id, voice, added_at)
        SELECT owner_id, model_id, voice, 0 FROM knowledge_subscription_speech_voices
        WHERE provider = 'gateway-tts' AND model_id <> '' AND voice <> ''`
        },
        {
          sql: `INSERT OR IGNORE INTO knowledge_subscription_speech_voice_options(owner_id, model_id, voice, added_at)
        SELECT owner_id, model_id, voice, 1 FROM knowledge_subscription_speech_verified
        WHERE model_id <> '' AND voice <> ''`
        }
      ]);
    // Each voice remembers when it was last chosen, so switching back to a model
    // returns to the voice the person was using on it rather than an arbitrary one.
    if (speechVersion < 5)
      await this.db.migrate('knowledge-subscription-speech-prefs', 5, [
        {
          sql: `ALTER TABLE knowledge_subscription_speech_voice_options
        ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0`
        },
        {
          // The voice in use is the last one chosen; start it ahead of the rest.
          sql: `UPDATE knowledge_subscription_speech_voice_options
        SET last_used_at = 1
        WHERE EXISTS (SELECT 1 FROM knowledge_subscription_speech_prefs AS prefs
          WHERE prefs.owner_id = knowledge_subscription_speech_voice_options.owner_id
            AND prefs.provider = 'gateway-tts'
            AND prefs.model_id = knowledge_subscription_speech_voice_options.model_id
            AND prefs.voice = knowledge_subscription_speech_voice_options.voice)`
        }
      ]);
    // The column defaults are the recovery path for plans saved before these
    // existed: every existing row reads back as 5 days and "follow the host".
    await this.db.migrate('knowledge-subscription-plan-window', 1, [
      {
        sql: `ALTER TABLE knowledge_subscription_plans ADD COLUMN days INTEGER NOT NULL DEFAULT 5`
      },
      {
        sql: `ALTER TABLE knowledge_subscription_plans ADD COLUMN orientation TEXT NOT NULL DEFAULT 'follow'`
      }
    ]);
  }

  private async builtinSources() {
    const { configuration: c } = this.settings;
    try {
      const path = c.sourcesPath ?? join(c.crawlerRoot!, 'tech_news', 'sources.json');
      const bytes = await readFile(path);
      if (c.sourcesPath && createHash('sha256').update(bytes).digest('hex') !== c.sourcesSha256)
        throw Error('sources_changed');
      // Every built-in listing host is always admitted, so no host filter is needed here.
      return sourceCatalog.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')));
    } catch {
      throw new KnowledgeSubscriptionError('订阅来源无法读取，请检查本机知识订阅配置后重试。', 503);
    }
  }

  private async admitted<T>(actor: LocalActor, task: (check: () => Promise<void>) => Promise<T>) {
    const principal = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const binding = await this.plugin.resolve(principal);
    if (!binding) throw new KnowledgeSubscriptionError('请先启用知识订阅插件。', 409);
    return this.plugin.withCommit(principal, binding, () =>
      task(() => this.plugin.assert(principal, binding))
    );
  }

  private admittedSourceChange<T>(actor: LocalActor, task: () => Promise<T>): Promise<T> {
    return this.admitted(actor, () =>
      this.db.coordinate('knowledge-subscription-sources:' + actor.ownerId, task)
    );
  }

  /**
   * Serializes one person's voice changes, from the first read. A voice list, the
   * choice in use and the proofs are three rows that must agree; two interleaved
   * changes could delete the voice another just chose, or leave a proof for a voice
   * that is gone. Separate from the source lock: the two guard different rows.
   */
  private coordinateVoiceChange<T>(actor: LocalActor, task: () => Promise<T>): Promise<T> {
    return this.db.coordinate('knowledge-subscription-speech:' + actor.ownerId, task);
  }

  private admittedVoiceChange<T>(actor: LocalActor, task: () => Promise<T>): Promise<T> {
    return this.admitted(actor, () => this.coordinateVoiceChange(actor, task));
  }

  private async customSources(ownerId: string) {
    const { rows } = await this.db.query(
      `SELECT ${sourceColumns} FROM knowledge_subscription_sources WHERE owner_id=? ORDER BY name,id`,
      [ownerId]
    );
    return rows.map(readSource);
  }

  private async sources(ownerId: string) {
    return [...(await this.builtinSources()), ...(await this.customSources(ownerId))].map(
      (source) => source.name
    );
  }

  private listing(value: unknown) {
    const result = z
      .url({ protocol: /^https$/ })
      .max(2048)
      .safeParse(value);
    if (!result.success)
      throw new KnowledgeSubscriptionError('请输入公开的 HTTPS 栏目或订阅网址。', 400);
    const url = new URL(result.data);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (
      url.port ||
      url.username ||
      url.password ||
      (!host.includes('.') && !isIP(host)) ||
      /(?:^|\.)(?:localhost|local|internal|intranet|corp)\.?$/i.test(host) ||
      (isIP(host) && nonPublicAddress(host))
    )
      throw new KnowledgeSubscriptionError('请输入公开的 HTTPS 栏目或订阅网址。', 400);
    url.hash = '';
    return url.href;
  }

  preview(actor: LocalActor, body: unknown, signal?: AbortSignal) {
    return this.admitted(actor, async (check) => {
      const fields = z.strictObject({ listing: z.string() }).safeParse(body);
      if (!fields.success)
        throw new KnowledgeSubscriptionError('请输入公开的 HTTPS 栏目或订阅网址。', 400);
      const listing = this.listing(fields.data.listing);
      const preview = await this.previewSource(listing, actor, check, signal);
      await check();
      const now = Date.now();
      for (const [key, entry] of this.previews) if (entry.expires <= now) this.previews.delete(key);
      const key = JSON.stringify([actor.ownerId, listing]);
      this.previews.delete(key);
      if (this.previews.size >= 256) this.previews.delete(this.previews.keys().next().value!);
      this.previews.set(key, {
        expires: now + 15 * 60000,
        imageHosts: new Set(preview.imageHosts)
      });
      return preview;
    });
  }

  addSource(actor: LocalActor, body: unknown) {
    return this.admitted(actor, async () => {
      const fields = z
        .strictObject({
          name: z.string().trim().min(1).max(100),
          listing: z.string(),
          imageHosts: knowledgeSourceImageHosts.optional()
        })
        .safeParse(body);
      if (!fields.success) throw new KnowledgeSubscriptionError('请填写来源名称和网址。', 400);
      const { name } = fields.data;
      const listing = this.listing(fields.data.listing);
      const imageHosts = [...new Set(fields.data.imageHosts)].sort();
      if (
        (await this.builtinSources()).some(
          (source) => source.name === name || new URL(source.listing).href === listing
        )
      )
        throw new KnowledgeSubscriptionError('该名称或网址已属于内置来源。', 409);
      return this.db.coordinate(cdnSettingsLock, async () => {
        const current = new Set(
          (await this.db.query(`SELECT host FROM ${cdnTable}`)).rows.map((row) => String(row.host))
        );
        const pending = imageHosts.filter((host) => !current.has(host));
        const existing = (await this.customSources(actor.ownerId)).find(
          (source) => source.listing === listing && source.name === name
        );
        if (existing && !pending.length) return existing;
        const previewKey = JSON.stringify([actor.ownerId, listing]);
        const preview = this.previews.get(previewKey);
        if (!preview || preview.expires <= Date.now())
          throw new KnowledgeSubscriptionError('请先预览这个网址，再添加来源。', 409);
        if (pending.some((host) => !preview.imageHosts.has(host)))
          throw new KnowledgeSubscriptionError('配图域名与预览不一致，请重新预览后选择。', 409);
        if (pending.length && current.size + pending.length > hostNetworkHostLimit)
          throw new KnowledgeSubscriptionError(
            '额外放行的域名最多可添加 64 个，请减少勾选项。',
            409
          );
        const id = existing?.id ?? newEntityId();
        const statements: SqliteStatement[] = [
          {
            sql: `INSERT INTO knowledge_subscription_sources(id,owner_id,name,listing)
            VALUES(?,?,?,?) ON CONFLICT DO NOTHING`,
            params: [id, actor.ownerId, name, listing]
          }
        ];
        for (const host of pending) {
          statements.push({
            sql: `INSERT INTO ${cdnTable}(host,source_name) SELECT ?,?
              WHERE EXISTS (SELECT 1 FROM knowledge_subscription_sources
                WHERE id=? AND owner_id=? AND name=? AND listing=?)
              ON CONFLICT(host) DO NOTHING`,
            params: [host, name, id, actor.ownerId, name, listing]
          });
        }
        statements.push({
          sql: `SELECT ${sourceColumns} FROM knowledge_subscription_sources WHERE owner_id=? AND name=? AND listing=?`,
          params: [actor.ownerId, name, listing]
        });
        const result = (await this.db.transaction(statements)).at(-1)?.rows[0];
        if (!result) throw new KnowledgeSubscriptionError('该来源名称或网址已被使用。', 409);
        if (pending.length) {
          this.previews.delete(previewKey);
          await this.refreshCdnHosts();
        }
        return readSource(result);
      });
    });
  }

  /** Rename a custom source; plans referencing the old name follow atomically. */
  updateSource(actor: LocalActor, body: unknown) {
    return this.admittedSourceChange(actor, async () => {
      const fields = z
        .strictObject({
          sourceId: z.uuidv7(),
          name: z.string().trim().min(1).max(100)
        })
        .safeParse(body);
      if (!fields.success)
        throw new KnowledgeSubscriptionError('请检查要修改的来源和新的来源名称。', 400);
      const { sourceId, name } = fields.data;
      const current = (await this.customSources(actor.ownerId)).find(
        (source) => source.id === sourceId
      );
      if (!current) throw new KnowledgeSubscriptionError('该来源已不存在，请刷新后重试。', 404);
      if (current.name === name) return current;
      if (
        (await this.builtinSources()).some((source) => source.name === name) ||
        (await this.customSources(actor.ownerId)).some(
          (source) => source.id !== sourceId && source.name === name
        )
      )
        throw new KnowledgeSubscriptionError('该来源名称已被使用，请换一个名称。', 409);
      {
        const plans = (
          await this.db.query(
            `SELECT ${columns} FROM knowledge_subscription_plans WHERE owner_id=? AND EXISTS (SELECT 1 FROM json_each(knowledge_subscription_plans.sources) WHERE value=?)`,
            [actor.ownerId, current.name]
          )
        ).rows.map(readPlan);
        const statements: {
          sql: string;
          params?: (string | number | null | Uint8Array)[];
        }[] = [
          {
            sql: 'UPDATE knowledge_subscription_sources SET name=? WHERE owner_id=? AND id=?',
            params: [name, actor.ownerId, sourceId]
          }
        ];
        for (const plan of plans)
          if (plan.sources.includes(current.name))
            statements.push({
              sql: 'UPDATE knowledge_subscription_plans SET sources=?,version=version+1 WHERE owner_id=? AND id=? AND version=?',
              params: [
                JSON.stringify(
                  plan.sources.map((source) => (source === current.name ? name : source))
                ),
                actor.ownerId,
                plan.id,
                plan.version
              ]
            });
        const failed = await this.db.transaction(statements).then(
          () => false,
          () => true
        );
        if (failed)
          throw new KnowledgeSubscriptionError('来源或方案已被其他操作修改，请刷新后重试。', 409);
      }
      // The attribution is named data, not a plan reference, so it is updated
      // under the CDN lock that every other writer of that table holds.
      await this.db.coordinate(cdnSettingsLock, async () => {
        await this.db.transaction([
          {
            sql: `UPDATE ${cdnTable} SET source_name=? WHERE source_name=?`,
            params: [name, current.name]
          }
        ]);
        await this.refreshCdnHosts();
      });
      const renamed = (await this.customSources(actor.ownerId)).find(
        (source) => source.id === sourceId
      );
      if (!renamed) throw new KnowledgeSubscriptionError('该来源已不存在，请刷新后重试。', 404);
      return renamed;
    });
  }

  /** Remove a custom source and drop it from every plan that references it. */
  removeSource(actor: LocalActor, body: unknown) {
    return this.admittedSourceChange(actor, async () => {
      const fields = z.strictObject({ sourceId: z.uuidv7() }).safeParse(body);
      if (!fields.success) throw new KnowledgeSubscriptionError('请指明要删除的来源。', 400);
      const sourceId = fields.data.sourceId;
      const current = (await this.customSources(actor.ownerId)).find(
        (source) => source.id === sourceId
      );
      if (!current) return { removed: true };
      const affected: SubscriptionPlan[] = [];
      {
        const plans = (
          await this.db.query(
            `SELECT ${columns} FROM knowledge_subscription_plans WHERE owner_id=? AND EXISTS (SELECT 1 FROM json_each(knowledge_subscription_plans.sources) WHERE value=?)`,
            [actor.ownerId, current.name]
          )
        ).rows.map(readPlan);
        const statements: SqliteStatement[] = [
          {
            sql: 'DELETE FROM knowledge_subscription_sources WHERE owner_id=? AND id=?',
            params: [actor.ownerId, sourceId]
          }
        ];
        for (const plan of plans) {
          if (!plan.sources.includes(current.name)) continue;
          const sources = plan.sources.filter((source) => source !== current.name);
          // A plan without sources cannot run; removing the source removes the plan.
          if (!sources.length) {
            statements.push({
              sql: 'DELETE FROM knowledge_subscription_plans WHERE owner_id=? AND id=? AND version=?',
              params: [actor.ownerId, plan.id, plan.version]
            });
            affected.push(plan);
          } else
            statements.push({
              sql: 'UPDATE knowledge_subscription_plans SET sources=?,version=version+1 WHERE owner_id=? AND id=? AND version=?',
              params: [JSON.stringify(sources), actor.ownerId, plan.id, plan.version]
            });
        }
        const failed = await this.db.transaction(statements).then(
          () => false,
          () => true
        );
        if (failed)
          throw new KnowledgeSubscriptionError('来源或方案已被其他操作修改，请刷新后重试。', 409);
      }
      // The source's own CDN hosts go with it: its pictures can no longer be
      // fetched once it is gone, so an allowlist entry for it is dead weight.
      // This writes the CDN table and so takes that table's lock (the one
      // addSource and the page hold). Hosts attributed to another source, or added by
      // hand, are left alone.
      await this.db.coordinate(cdnSettingsLock, async () => {
        await this.db.transaction([
          { sql: `DELETE FROM ${cdnTable} WHERE source_name=?`, params: [current.name] }
        ]);
        await this.refreshCdnHosts();
      });
      return { removed: true, removedPlanIds: affected.map((plan) => plan.id) };
    });
  }

  /** Delete a saved plan. Sources stay available for other plans. */
  removePlan(actor: LocalActor, planId: string) {
    return this.admitted(actor, async () => {
      if (!isEntityId(planId)) throw new KnowledgeSubscriptionError('请指明要删除的方案。', 400);
      const { rows } = await this.db.query(
        'DELETE FROM knowledge_subscription_plans WHERE owner_id=? AND id=? RETURNING id',
        [actor.ownerId, planId]
      );
      if (!rows[0]) throw new KnowledgeSubscriptionError('该方案已不存在，请刷新后重试。', 404);
      return { removed: true };
    });
  }

  selectedCustomSources(actor: LocalActor, names: string[]) {
    return this.admitted(actor, async () => {
      await this.checkSources(actor.ownerId, names);
      return (await this.customSources(actor.ownerId)).filter((source) =>
        names.includes(source.name)
      );
    });
  }

  list(actor: LocalActor) {
    return this.admitted(actor, async () => {
      const customSources = await this.customSources(actor.ownerId);
      const builtins = await this.builtinSources();
      return {
        sources: [...new Set([...builtins, ...customSources].map((source) => source.name))],
        builtinSources: builtins.map(({ name, listing }) => ({
          name,
          hostname: new URL(listing).hostname
        })),
        ...(customSources.length ? { customSources } : {}),
        videoAvailable: await this.videoAvailable(),
        plans: (
          await this.db.query(
            `SELECT ${columns} FROM knowledge_subscription_plans WHERE owner_id=? ORDER BY name,id`,
            [actor.ownerId]
          )
        ).rows.map(readPlan)
      };
    });
  }

  async automationChoices(actor: LocalActor) {
    const principal = {
      tenantId: actor.tenantId,
      subjectId: actor.userId,
      subjectKind: 'user' as const
    };
    const binding = await this.plugin.resolve(principal);
    if (!binding) return [];
    return this.plugin.withCommit(principal, binding, async () => {
      const { rows } = await this.db.query(
        'SELECT id,name FROM knowledge_subscription_plans WHERE owner_id=? ORDER BY name,id',
        [actor.ownerId]
      );
      return rows.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        selection: {
          ...knowledgePlanSelection(String(row.id)),
          // Scheduling a delivery never authorizes changes to the host's CDN allowlist.
          operations: ['knowledge.brief', 'knowledge.video']
        }
      }));
    });
  }

  private async checkSources(ownerId: string, names: string[]) {
    const available = await this.sources(ownerId);
    if (!names.every((name) => available.includes(name)))
      throw new KnowledgeSubscriptionError('所选数据源已不可用，请重新选择。', 409);
  }

  save(actor: LocalActor, body: unknown, planId?: string) {
    return this.admittedSourceChange(actor, async () => {
      const parsed = subscriptionPlanFields
        .extend({ version: z.number().int().positive().optional() })
        .safeParse(body);
      const update = planId !== undefined;
      if (
        !parsed.success ||
        update !== (parsed.data.version !== undefined) ||
        (update && !isEntityId(planId))
      )
        throw new KnowledgeSubscriptionError('请检查方案名称、数据源和关注点。', 400);
      const { name, sources, focus, days, orientation } = parsed.data;
      await this.checkSources(actor.ownerId, sources);
      const params = [name, JSON.stringify(sources), focus, days, orientation, actor.ownerId];
      const result = update
        ? await this.db.query(
            `UPDATE OR IGNORE knowledge_subscription_plans SET name=?,sources=?,focus=?,days=?,orientation=?,version=version+1 WHERE owner_id=? AND id=? AND version=? RETURNING ${columns}`,
            [...params, planId, parsed.data.version!]
          )
        : await this.db.query(
            `INSERT INTO knowledge_subscription_plans(name,sources,focus,days,orientation,owner_id,id,version) VALUES(?,?,?,?,?,?,?,1) ON CONFLICT(owner_id,name) DO NOTHING RETURNING ${columns}`,
            [...params, newEntityId()]
          );
      if (!result.rows[0])
        throw new KnowledgeSubscriptionError(
          update
            ? '方案已更改或名称已被使用，请重新打开后保存。'
            : '方案名称已被使用，请换一个名称。',
          409
        );
      return readPlan(result.rows[0]);
    });
  }

  async sessionConfig(actor: LocalActor, config: unknown): Promise<{ plan?: SubscriptionPlan }> {
    const choice = subscriptionPlanChoice.safeParse(config);
    if (!choice.success) throw Error('请选择有效的订阅方案。');
    if (!choice.data.planId) return {};
    const planId = choice.data.planId;
    return this.admitted(actor, async () => {
      const row = (
        await this.db.query(
          `SELECT ${columns} FROM knowledge_subscription_plans WHERE owner_id=? AND id=?`,
          [actor.ownerId, planId]
        )
      ).rows[0];
      if (!row) throw Error('订阅方案已不可用，请重新选择。');
      const plan = readPlan(row);
      await this.checkSources(actor.ownerId, plan.sources);
      return { plan };
    });
  }

  /**
   * The newest brief this plan has delivered in any of the owner's sessions,
   * whether a scheduled run or a conversation made it. The plan must be the
   * owner's own before any session is read.
   */
  async planBrief(
    actor: LocalActor,
    sessions: BriefLatestSessions,
    workspaceId: string,
    planId: string,
    signal: AbortSignal
  ) {
    return this.admitted(actor, async (check) => {
      const owned = await this.db.query(
        'SELECT 1 FROM knowledge_subscription_plans WHERE owner_id=? AND id=?',
        [actor.ownerId, planId]
      );
      if (!owned.rows.length) throw new KnowledgeSubscriptionError('订阅方案已不可用。', 404);
      const brief = await latestPlanBrief(sessions, workspaceId, actor, planId, signal);
      await check();
      return brief;
    });
  }

  async briefHistory(
    actor: LocalActor,
    sessions: BriefHistorySessions,
    workspaceId: string,
    query: unknown,
    signal: AbortSignal
  ) {
    const parsed = briefHistoryQuery.safeParse(query);
    if (!parsed.success) throw new KnowledgeSubscriptionError('简报日期或翻页参数无效。', 400);
    return this.admitted(actor, async (check) => {
      const history = await listBriefHistory(sessions, workspaceId, actor, parsed.data, signal);
      await check();
      return history;
    });
  }

  /** Narration exists only for video. Without FFmpeg the speech tools are not registered. */
  private async requireVideo() {
    if (!(await this.videoAvailable()))
      throw new KnowledgeSubscriptionError(
        '本机未配置可用的 FFmpeg，视频配音不可用。请到「能力 → 插件 → 知识订阅」页面的“本机运行配置”区域检查 ffmpeg 与 ffprobe 的路径后重试。',
        409
      );
  }

  /**
   * Whether one narration was proven by a real synthesis. A person's own macOS
   * voice needs no proof: it never leaves the machine and cannot be refused.
   */
  async narrationVerified(
    ownerId: string,
    provider: string,
    modelId: string,
    voice: string
  ): Promise<boolean> {
    if (provider !== 'gateway-tts') return true;
    if (!modelId || !voice) return false;
    const { rows } = await this.db.query(
      'SELECT 1 FROM knowledge_subscription_speech_verified WHERE owner_id=? AND model_id=? AND voice=?',
      [ownerId, modelId, voice]
    );
    return rows.length > 0;
  }

  private async modelName(actor: LocalActor, modelId: string): Promise<string> {
    const known = (await this.ttsModels(actor)).find((row) => row.modelId === modelId);
    if (known) return known.name;
    // No longer offered (disabled or removed): the id is all there is, so say so
    // rather than present a bare id as if it were a name.
    return '（已不可用的语音模型）';
  }

  /**
   * What the voice tools report back: the model by name, its saved voices with
   * whether each is proven, and which voice is in use. The same shape from every
   * voice operation, so a change of model is followed by that model's own list
   * without a second lookup.
   */
  async voiceReport(actor: LocalActor, modelId: string) {
    const { rows } = await this.db.query(
      'SELECT provider, model_id, voice FROM knowledge_subscription_speech_prefs WHERE owner_id=?',
      [actor.ownerId]
    );
    const current = rows[0];
    const inUse =
      current && String(current.provider) === 'gateway-tts' && String(current.model_id) === modelId
        ? String(current.voice)
        : '';
    const voices = await this.savedVoices(actor.ownerId, modelId);
    return {
      modelName: await this.modelName(actor, modelId),
      voices,
      currentVoice: inUse,
      currentVoiceVerified: voices.find((row) => row.voice === inUse)?.verified ?? false
    };
  }

  /**
   * Proves one saved voice for one model with a short real synthesis and remembers
   * the proof. Switching back to a proven voice later stays proven; a refused voice
   * keeps its place, unproven, so it can be corrected or removed.
   */
  verifySpeechPrefs(actor: LocalActor, body: unknown, signal: AbortSignal) {
    return this.admitted(actor, async (check) => {
      await this.requireVideo();
      const parsed = z
        .strictObject({ modelId: z.uuidv7(), voice: z.string().trim().min(1).max(64) })
        .safeParse(body);
      if (!parsed.success)
        throw new KnowledgeSubscriptionError('请先选择语音模型并填写音色，再验证配音。', 400);
      const { modelId, voice } = parsed.data;
      if (!(await this.ttsModelIds(actor)).includes(modelId))
        throw new KnowledgeSubscriptionError('所选语音模型不可用，请重新选择。', 400);
      // The synthesis is a network call that can take seconds, so it runs outside
      // the voice lock: other changes are not held behind it.
      const result = await this.verifyNarration(actor, modelId, voice, signal);
      if (!result.ok) throw new KnowledgeSubscriptionError(result.reason, 422);
      await check();
      return this.admittedVoiceChange(actor, async () => {
        // The voice may have been removed while the provider answered. A proof
        // for a voice that is gone must not bring it back.
        if (!(await this.savedVoices(actor.ownerId, modelId)).some((row) => row.voice === voice))
          throw new KnowledgeSubscriptionError('这个音色已被删除，请重新添加后再验证。', 409);
        await this.db.query(
          `INSERT INTO knowledge_subscription_speech_verified(owner_id, model_id, voice, verified_at)
            VALUES(?,?,?,?) ON CONFLICT(owner_id, model_id, voice) DO UPDATE SET verified_at=excluded.verified_at`,
          [actor.ownerId, modelId, voice, Date.now()]
        );
        return {
          verified: true,
          voice,
          message: `音色 ${voice} 验证通过，可以用它生成视频了。`,
          ...(await this.voiceReport(actor, modelId))
        };
      });
    });
  }

  /** Per-owner video narration preferences; operator config is the fallback. */
  speechPrefs(actor: LocalActor) {
    return this.admitted(actor, async () => {
      await this.requireVideo();
      const { rows } = await this.db.query(
        'SELECT provider, model_id, voice FROM knowledge_subscription_speech_prefs WHERE owner_id=?',
        [actor.ownerId]
      );
      const row = rows[0];
      if (!row) return null;
      const provider = String(row.provider) as 'gateway-tts' | 'macos-speech';
      const modelId = String(row.model_id);
      const voice = String(row.voice);
      return {
        provider,
        modelId,
        voice,
        ...(provider === 'gateway-tts'
          ? { voices: await this.savedVoices(actor.ownerId, modelId) }
          : {}),
        verified: await this.narrationVerified(actor.ownerId, provider, modelId, voice)
      };
    });
  }

  /**
   * Every voice the person saved for one model, each with whether a real synthesis
   * proved it and when it was last chosen. An unproven voice can be saved and
   * picked, but not used for a video.
   */
  private async savedVoices(ownerId: string, modelId: string) {
    const { rows } = await this.db.query(
      `SELECT option.voice AS voice, verified.verified_at IS NOT NULL AS verified,
        option.last_used_at AS last_used_at
       FROM knowledge_subscription_speech_voice_options AS option
       LEFT JOIN knowledge_subscription_speech_verified AS verified
         ON verified.owner_id = option.owner_id AND verified.model_id = option.model_id
        AND verified.voice = option.voice
       WHERE option.owner_id=? AND option.model_id=? ORDER BY option.added_at, option.voice`,
      [ownerId, modelId]
    );
    return rows.map((row) => ({
      voice: String(row.voice),
      verified: Boolean(row.verified),
      lastUsedAt: Number(row.last_used_at ?? 0)
    }));
  }

  /** Operator-configured default speech settings for the plugin page picker. */
  speechDefaults() {
    const c = this.settings.configuration;
    return {
      provider: c.speechProvider ?? '',
      modelId: c.speechTtsModel ?? '',
      voice: c.speechVoice ?? '',
      macSupported: process.platform === 'darwin'
    };
  }

  saveSpeechPrefs(actor: LocalActor, body: unknown) {
    return this.admittedVoiceChange(actor, async () => {
      await this.requireVideo();
      const parsed = z
        .strictObject({
          provider: z.enum(['gateway-tts', 'macos-speech']),
          modelId: z.string().max(128),
          voice: z.string().trim().max(64),
          // Absent keeps the page's behaviour: save and switch to it. A conversation
          // adds a voice with false, so saving for another model never changes what
          // a video will speak; switching is the person's separate yes.
          activate: z.boolean().optional()
        })
        .safeParse(body);
      if (!parsed.success)
        throw new KnowledgeSubscriptionError('请检查语音配置的模型与音色。', 400);
      const { provider, modelId } = parsed.data;
      const voice = parsed.data.voice;
      const activate = parsed.data.activate ?? true;
      if (provider === 'gateway-tts') {
        if (!isEntityId(modelId))
          throw new KnowledgeSubscriptionError('语音模型无效，请重新选择。', 400);
        // Selection, not free text: the saved model must be one the host
        // actually resolved as an authorized openai.audio.speech route.
        const authorized = await this.ttsModelIds(actor);
        if (!authorized.includes(modelId))
          throw new KnowledgeSubscriptionError('所选语音模型不可用，请从可用列表中重新选择。', 400);
        if (!activate && !voice)
          throw new KnowledgeSubscriptionError('请先填写要添加的音色。', 400);
      } else if (!voice) throw new KnowledgeSubscriptionError('请先选择音色。', 400);
      await this.db.transaction([
        // An empty gateway voice only records the model, for when nothing is picked
        // yet. A voice that is chosen joins the model's list whether or not it is proven.
        ...(provider === 'gateway-tts' && voice
          ? [
              {
                sql: `INSERT OR IGNORE INTO knowledge_subscription_speech_voice_options(owner_id, model_id, voice, added_at)
                  VALUES(?,?,?,?)`,
                params: [actor.ownerId, modelId, voice, Date.now()]
              }
            ]
          : []),
        ...(activate
          ? [
              {
                sql: `INSERT INTO knowledge_subscription_speech_prefs(owner_id, provider, model_id, voice)
                  VALUES(?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET provider=excluded.provider,
                    model_id=excluded.model_id, voice=excluded.voice`,
                params: [actor.ownerId, provider, modelId, voice]
              },
              // Choosing a voice is what "last used" means; adding one is not. Only
              // the chosen voice carries it, so the model has exactly one such voice.
              ...(provider === 'gateway-tts' && voice
                ? [
                    {
                      sql: `UPDATE knowledge_subscription_speech_voice_options
                        SET last_used_at=0 WHERE owner_id=? AND model_id=? AND voice<>?`,
                      params: [actor.ownerId, modelId, voice]
                    },
                    {
                      sql: `UPDATE knowledge_subscription_speech_voice_options
                        SET last_used_at=? WHERE owner_id=? AND model_id=? AND voice=?`,
                      params: [Date.now(), actor.ownerId, modelId, voice]
                    }
                  ]
                : [])
            ]
          : [])
      ]);
      if (provider !== 'gateway-tts') return { provider, modelId, voice, switched: activate };
      const report = await this.voiceReport(actor, modelId);
      const proven = report.voices.find((row) => row.voice === voice)?.verified ?? false;
      // A voice added for the model in use is already what a video would speak; for
      // any other model it is not, and switching to it is a separate decision.
      const inUse = report.currentVoice === voice;
      // The assistant acts on these. A voice that is not proven still needs the
      // question about proving it; one that is not in use needs the question about
      // switching, unless the person already asked to switch.
      const next =
        !proven || (!activate && !inUse)
          ? {
              nextStep: {
                askVerify: !proven,
                askSwitch: !activate && !inUse
              }
            }
          : {};
      return {
        provider,
        modelId,
        voice,
        switched: activate,
        ...report,
        ...next,
        message: activate
          ? `已切换到 ${report.modelName} 的音色 ${voice || '（未选择）'}。${proven ? '' : '这个音色还没有验证，接下来问用户要不要现在验证它。'}`
          : proven
            ? `已把音色 ${voice} 添加到 ${report.modelName}，它是已验证的音色，当前使用的配音没有改变。${inUse ? '' : '接下来问用户要不要切换到这个模型和这个音色。'}`
            : `已把音色 ${voice} 添加到 ${report.modelName}，它还没有验证，当前使用的配音没有改变。接下来先问用户要不要现在验证这个音色${inUse ? '。' : '，再问要不要切换到这个模型和这个音色。'}`
      };
    });
  }

  /** Forgets one saved voice. Removing the voice in use leaves the choice empty. */
  removeSpeechVoice(actor: LocalActor, body: unknown) {
    return this.admittedVoiceChange(actor, async () => {
      await this.requireVideo();
      const parsed = z
        .strictObject({ modelId: z.uuidv7(), voice: z.string().trim().min(1).max(64) })
        .safeParse(body);
      if (!parsed.success) throw new KnowledgeSubscriptionError('请指明要删除的模型和音色。', 400);
      const { modelId, voice } = parsed.data;
      const before = await this.voiceReport(actor, modelId);
      // Deleting the voice a video would speak leaves nothing chosen. That is the one
      // case the person has to pick again, so the result says which case this was.
      const wasInUse = before.currentVoice === voice;
      await this.db.transaction([
        {
          sql: 'DELETE FROM knowledge_subscription_speech_voice_options WHERE owner_id=? AND model_id=? AND voice=?',
          params: [actor.ownerId, modelId, voice]
        },
        {
          sql: 'DELETE FROM knowledge_subscription_speech_verified WHERE owner_id=? AND model_id=? AND voice=?',
          params: [actor.ownerId, modelId, voice]
        },
        // The removed voice cannot be spoken any more, so it stops being the choice too.
        {
          sql: "UPDATE knowledge_subscription_speech_prefs SET voice='' WHERE owner_id=? AND provider='gateway-tts' AND model_id=? AND voice=?",
          params: [actor.ownerId, modelId, voice]
        }
      ]);
      const report = await this.voiceReport(actor, modelId);
      return {
        removed: true,
        voice,
        wasInUse,
        ...report,
        message: wasInUse
          ? `已删除 ${report.modelName} 正在使用的音色 ${voice}。现在没有音色，需要从剩下的音色里重新选择一个。`
          : `已删除 ${report.modelName} 的音色 ${voice}，当前使用的配音没有改变。`
      };
    });
  }

  /**
   * Forgets every saved voice of a speech model the person removed from the
   * catalog. Voices are keyed by the catalog model id, which is never reused, so
   * the records could not match a model added later; leaving them would only
   * keep a dangling narration choice. Runs under the voice lock: a voice save
   * that is still in flight must finish first, or it would write the rows back.
   */
  async forgetSpeechModel(actor: LocalActor, modelId: string): Promise<void> {
    await this.coordinateVoiceChange(actor, () =>
      this.db.transaction([
        {
          sql: 'DELETE FROM knowledge_subscription_speech_voice_options WHERE owner_id=? AND model_id=?',
          params: [actor.ownerId, modelId]
        },
        {
          sql: 'DELETE FROM knowledge_subscription_speech_verified WHERE owner_id=? AND model_id=?',
          params: [actor.ownerId, modelId]
        },
        {
          sql: "DELETE FROM knowledge_subscription_speech_prefs WHERE owner_id=? AND provider='gateway-tts' AND model_id=?",
          params: [actor.ownerId, modelId]
        }
      ])
    );
  }
}

export function knowledgeAutomationResources(
  plans: KnowledgeSubscriptionPlans,
  current: () => Promise<LocalActor | null>
): Plugin.Object {
  return {
    name: 'knowledge-subscription-automation-resources',
    inject: ['knowledge-subscription', 'automation'],
    apply(ctx) {
      ctx.automation.registerResourceProvider({
        key: 'knowledge-subscription',
        async list(actor: AutomationActor) {
          const owner = await current();
          return owner?.tenantId === actor.tenantId && owner.userId === actor.userId
            ? plans.automationChoices(owner)
            : [];
        }
      });
    }
  };
}
