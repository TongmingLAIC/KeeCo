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
  subscriptionPlanFields,
  subscriptionPlanSchema,
  type SubscriptionPlan
} from '@keeco/contracts';
import type { SqliteDatabase, SqliteValue } from '@keeco/storage';
import { z } from 'zod';
import type {
  LocalActor,
  LocalPluginAdmission
} from '../../../composition/local-authority-contracts.js';

type Settings = { configuration: Record<string, string>; networkHosts: string[] };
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
  return subscriptionPlanSchema.parse({ ...row, sources: JSON.parse(String(row.sources)) });
}
const columns = 'id,name,sources,focus,version';

export class KnowledgeSubscriptionPlans {
  private readonly previews = new Map<string, number>();
  /** Authorized TTS model ids; injected by the host assembly for save validation. */
  ttsModelIds: (actor: LocalActor) => Promise<string[]> = async () => [];
  constructor(
    private db: SqliteDatabase,
    private settings: Settings,
    private plugin: LocalPluginAdmission,
    private previewSource: (
      listing: string,
      actor: LocalActor,
      check: () => Promise<void>,
      signal?: AbortSignal
    ) => Promise<KnowledgeSourcePreview>
  ) {}

  async initialize() {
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
  }

  private async builtinSources() {
    const { configuration: c, networkHosts } = this.settings;
    try {
      const path = c.sourcesPath ?? join(c.crawlerRoot!, 'tech_news', 'sources.json');
      const bytes = await readFile(path);
      if (c.sourcesPath && createHash('sha256').update(bytes).digest('hex') !== c.sourcesSha256)
        throw Error('sources_changed');
      const sources = sourceCatalog.parse(
        JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
      );
      return sources.filter((s) => networkHosts.includes(new URL(s.listing).hostname));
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

  private async customSources(ownerId: string) {
    const { rows } = await this.db.query(
      'SELECT id,name,listing FROM knowledge_subscription_sources WHERE owner_id=? ORDER BY name,id',
      [ownerId]
    );
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      listing: String(row.listing)
    }));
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
      for (const [key, expires] of this.previews) if (expires <= now) this.previews.delete(key);
      if (this.previews.size >= 256) this.previews.delete(this.previews.keys().next().value!);
      this.previews.set(JSON.stringify([actor.ownerId, listing]), now + 15 * 60000);
      return preview;
    });
  }

  addSource(actor: LocalActor, body: unknown) {
    return this.admitted(actor, async () => {
      const fields = z
        .strictObject({ name: z.string().trim().min(1).max(100), listing: z.string() })
        .safeParse(body);
      if (!fields.success) throw new KnowledgeSubscriptionError('请填写来源名称和网址。', 400);
      const { name } = fields.data;
      const listing = this.listing(fields.data.listing);
      if (
        (await this.builtinSources()).some(
          (source) => source.name === name || new URL(source.listing).href === listing
        )
      )
        throw new KnowledgeSubscriptionError('该名称或网址已属于内置来源。', 409);
      const existing = (await this.customSources(actor.ownerId)).find(
        (source) => source.listing === listing && source.name === name
      );
      if (existing) return existing;
      if ((this.previews.get(JSON.stringify([actor.ownerId, listing])) ?? 0) <= Date.now())
        throw new KnowledgeSubscriptionError('请先预览这个网址，再添加来源。', 409);
      const { rows } = await this.db.query(
        `INSERT INTO knowledge_subscription_sources(id,owner_id,name,listing) VALUES(?,?,?,?)
         ON CONFLICT DO NOTHING RETURNING id,name,listing`,
        [newEntityId(), actor.ownerId, name, listing]
      );
      const saved =
        rows[0] ??
        (await this.customSources(actor.ownerId)).find(
          (source) => source.listing === listing && source.name === name
        );
      if (!saved) throw new KnowledgeSubscriptionError('该来源名称或网址已被使用。', 409);
      return saved;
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
      return {
        sources: [
          ...new Set(
            [...(await this.builtinSources()), ...customSources].map((source) => source.name)
          )
        ],
        ...(customSources.length ? { customSources } : {}),
        videoAvailable: Boolean(this.settings.configuration.ffmpeg),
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
        selection: knowledgePlanSelection(
          String(row.id),
          Boolean(this.settings.configuration.ffmpeg)
        )
      }));
    });
  }

  private async checkSources(ownerId: string, names: string[]) {
    const available = await this.sources(ownerId);
    if (!names.every((name) => available.includes(name)))
      throw new KnowledgeSubscriptionError('所选数据源已不可用，请重新选择。', 409);
  }

  save(actor: LocalActor, body: unknown, planId?: string) {
    return this.admitted(actor, async () => {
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
      const { name, sources, focus } = parsed.data;
      await this.checkSources(actor.ownerId, sources);
      const params = [name, JSON.stringify(sources), focus, actor.ownerId];
      const result = update
        ? await this.db.query(
            `UPDATE OR IGNORE knowledge_subscription_plans SET name=?,sources=?,focus=?,version=version+1 WHERE owner_id=? AND id=? AND version=? RETURNING ${columns}`,
            [...params, planId, parsed.data.version!]
          )
        : await this.db.query(
            `INSERT INTO knowledge_subscription_plans(name,sources,focus,owner_id,id,version) VALUES(?,?,?,?,?,1) ON CONFLICT(owner_id,name) DO NOTHING RETURNING ${columns}`,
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

  async sessionConfig(actor: LocalActor, config: unknown) {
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

  /** Narration exists only for video. Without FFmpeg the speech tools are not registered. */
  private requireVideo() {
    if (!this.settings.configuration.ffmpeg)
      throw new KnowledgeSubscriptionError('本机未配置 FFmpeg，视频配音不可用。', 409);
  }

  private async rememberedVoices(ownerId: string) {
    const { rows } = await this.db.query(
      `SELECT provider, model_id, voice FROM knowledge_subscription_speech_voices
       WHERE owner_id=? ORDER BY provider, model_id`,
      [ownerId]
    );
    return rows.map((row) => ({
      provider: String(row.provider) as 'gateway-tts' | 'macos-speech',
      modelId: String(row.model_id),
      voice: String(row.voice)
    }));
  }

  /** Per-owner video narration preferences; operator config is the fallback. */
  speechPrefs(actor: LocalActor) {
    this.requireVideo();
    return this.admitted(actor, async () => {
      const voices = await this.rememberedVoices(actor.ownerId);
      const { rows } = await this.db.query(
        'SELECT provider, model_id, voice FROM knowledge_subscription_speech_prefs WHERE owner_id=?',
        [actor.ownerId]
      );
      const row = rows[0];
      return row
        ? {
            provider: String(row.provider) as 'gateway-tts' | 'macos-speech',
            modelId: String(row.model_id),
            voice: String(row.voice),
            voices
          }
        : null;
    });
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
    this.requireVideo();
    return this.admitted(actor, async () => {
      const parsed = z
        .strictObject({
          provider: z.enum(['gateway-tts', 'macos-speech']),
          modelId: z.string().max(128),
          // Voice binds to the provider/model pair; switching either resets it
          // to empty until the user picks a voice valid for the new selection.
          voice: z.string().trim().max(64)
        })
        .safeParse(body);
      if (!parsed.success)
        throw new KnowledgeSubscriptionError('请检查语音配置的模型与音色。', 400);
      const { provider, modelId } = parsed.data;
      let { voice } = parsed.data;
      if (provider === 'gateway-tts' && !isEntityId(modelId))
        throw new KnowledgeSubscriptionError('语音模型无效，请重新选择。', 400);
      if (provider === 'gateway-tts') {
        // Selection, not free text: the saved model must be one the host
        // actually resolved as an authorized openai.audio.speech route.
        const authorized = await this.ttsModelIds(actor);
        if (!authorized.includes(modelId))
          throw new KnowledgeSubscriptionError(
            '所选语音模型不可用，请从可用列表中重新选择。',
            400
          );
      }
      const remembered = (await this.rememberedVoices(actor.ownerId)).find(
        (row) => row.provider === provider && row.modelId === modelId
      );
      if (!voice) voice = remembered?.voice ?? '';
      if (!voice)
        throw new KnowledgeSubscriptionError(
          '该模型还没有音色。请让用户填写音色后再保存，不要沿用其他模型的音色，也不要改当前选择。',
          400
        );
      await this.db.query(
        `INSERT INTO knowledge_subscription_speech_voices(owner_id, provider, model_id, voice)
         VALUES(?,?,?,?)
         ON CONFLICT(owner_id, provider, model_id) DO UPDATE SET voice=excluded.voice`,
        [actor.ownerId, provider, modelId, voice]
      );
      await this.db.query(
        `INSERT INTO knowledge_subscription_speech_prefs(owner_id, provider, model_id, voice)
         VALUES(?,?,?,?)
         ON CONFLICT(owner_id) DO UPDATE SET provider=excluded.provider,
           model_id=excluded.model_id, voice=excluded.voice`,
        [actor.ownerId, provider, modelId, voice]
      );
      return { provider, modelId, voice, voices: await this.rememberedVoices(actor.ownerId) };
    });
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
