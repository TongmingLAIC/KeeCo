import { randomBytes } from 'node:crypto';
import { readFile, open, rename, unlink } from 'node:fs/promises';
import { SecretsBox } from '@keeco/secrets';
import { z } from 'zod';
import { configSchema, type AppConfig } from './index.js';

/** Trusted host adapters for Cordis configuration. Never accepts module names,
 * credentials-file paths, master keys or arbitrary application config paths. */
export const platformPluginSettings = {
  foundation: {
    title: '数据库连接',
    path: 'database',
    fields: {
      connectionString: z
        .string()
        .regex(/^postgres(?:ql)?:\/\//)
        .max(8192)
        .meta({
          title: '数据库连接地址',
          description:
            '包含账号密码，仅加密保存，不回显。保存不迁移数据；重启前须确认目标库已按发布流程准备。',
          writeOnly: true
        }),
      schema: z
        .string()
        .regex(/^[a-z][a-z0-9_]*$/)
        .max(63)
        .meta({ title: '数据库 Schema', description: '目标命名空间；不会创建或迁移业务数据。' }),
      maxConnections: z
        .number()
        .int()
        .min(1)
        .max(50)
        .meta({ title: '连接池上限', description: '每个服务进程的最大数据库连接数，1–50。' })
    }
  },
  monitor: {
    title: '运行监测',
    path: 'monitor',
    fields: {
      capacity: z.number().int().min(10).max(10000).meta({
        title: '平台事件保留数量',
        description: '平台监测缓冲区，10–10000；不改变会话内独立监测实例。'
      })
    }
  },
  'agent-context': {
    title: '智能体上下文',
    path: 'runtime.context',
    fields: {
      strategy: z
        .string()
        .regex(/^[a-z0-9][a-z0-9._-]*$/)
        .max(128)
        .meta({
          title: '上下文策略',
          description:
            'auto 按上下文压力收缩可回读的旧工具输出；full 保留完整上下文，也可指定已注册策略。'
        }),
      maxCharacters: z
        .number()
        .int()
        .min(256)
        .max(2000000)
        .meta({ title: '字符预算', description: '按所选策略使用，必须大于摘要字符预算。' }),
      summaryCharacters: z.number().int().min(64).max(32768).meta({ title: '摘要字符预算' }),
      maxInputTokens: z
        .number()
        .int()
        .min(256)
        .max(2000000)
        .meta({ title: '输入 Token 预算', description: '可选；清除后使用部署文件中的值。' }),
      reservedOutputTokens: z
        .number()
        .int()
        .min(0)
        .meta({ title: '预留输出 Token', description: '必须小于输入 Token 预算（如已设置）。' }),
      contributorTimeoutMs: z
        .number()
        .int()
        .min(1)
        .max(60000)
        .meta({ title: '上下文贡献者超时（毫秒）' })
    }
  },
  'agent-loop': {
    title: '任务运行并发与租约',
    path: 'runtime',
    fields: {
      maxConcurrentAttempts: z.number().int().min(1).max(256).meta({
        title: '任务并发上限',
        description: '当前执行进程的并发上限，不授予企业额外额度。'
      }),
      maxConcurrentDebugAttempts: z
        .number()
        .int()
        .min(1)
        .max(256)
        .meta({ title: '调试任务并发上限' }),
      maxConcurrentDebugRuns: z.number().int().min(1).max(64).meta({ title: '调试运行并发上限' }),
      leaseTtlMs: z.number().int().min(1000).max(3600000).meta({ title: '租约有效期（毫秒）' }),
      leaseRenewIntervalMs: z
        .number()
        .int()
        .min(100)
        .max(600000)
        .meta({ title: '租约续期间隔（毫秒）', description: '可选；须小于租约有效期。' })
    }
  },
  conversion: {
    title: '能力转化调度',
    path: 'composition.api',
    fields: {
      sweepIntervalMs: z
        .number()
        .int()
        .min(100)
        .max(60000)
        .meta({ title: '扫描间隔（毫秒）', default: 2000 }),
      leaseTtlMs: z
        .number()
        .int()
        .min(1000)
        .max(600000)
        .meta({ title: '候选处理租约（毫秒）', default: 30000 }),
      sweepBatch: z.number().int().min(1).max(64).meta({ title: '每轮扫描数量', default: 8 }),
      observationTimeoutMs: z
        .number()
        .int()
        .min(60000)
        .max(86400000)
        .meta({ title: '观察超时（毫秒）', default: 1800000 })
    }
  }
} as const;
export type PlatformPluginSettingsKey = keyof typeof platformPluginSettings;
type Values = Record<string, unknown>;
type State = { version: number; groups: Record<string, Values> };
const stateSchema = z.strictObject({
  version: z.number().int().positive(),
  groups: z.record(z.string(), z.record(z.string(), z.unknown()))
});
const sources = new WeakMap<AppConfig, PlatformPluginConfiguration>();
const aad = Buffer.from('keeco:cordis-platform-configuration:v1');

export function platformPluginConfiguration(config: AppConfig) {
  return sources.get(config);
}
export function isPlatformPluginSettingsKey(key: string): key is PlatformPluginSettingsKey {
  return Object.hasOwn(platformPluginSettings, key);
}
function group(config: AppConfig, key: PlatformPluginSettingsKey): Values {
  if (key === 'conversion')
    return {
      sweepIntervalMs: 2000,
      leaseTtlMs: 30000,
      sweepBatch: 8,
      observationTimeoutMs: 1800000,
      ...(config.composition.api.find((row) => row.id === 'keeco-conversion')?.config as Values)
    };
  let value: unknown = config;
  for (const field of platformPluginSettings[key].path.split('.'))
    value = (value as Values | null)?.[field];
  const fields = value && typeof value === 'object' ? (value as Values) : {};
  const entryId =
    key === 'monitor'
      ? 'keeco-monitor'
      : key === 'agent-context'
        ? 'keeco-agent-context'
        : undefined;
  return {
    ...fields,
    ...(entryId ? (config.composition.api.find((row) => row.id === entryId)?.config as Values) : {})
  };
}
function schema(key: PlatformPluginSettingsKey) {
  return z.strictObject(platformPluginSettings[key].fields).partial();
}
function apply(base: AppConfig, state: State): AppConfig {
  const result = structuredClone(base);
  for (const [key, fields] of Object.entries(state.groups)) {
    if (!isPlatformPluginSettingsKey(key)) throw new Error('未知的插件配置。');
    const parsed = schema(key).safeParse(fields);
    if (!parsed.success) throw new Error('配置字段或字段之间的约束不正确。');
    const entryId =
      key === 'conversion'
        ? 'keeco-conversion'
        : key === 'monitor'
          ? 'keeco-monitor'
          : key === 'agent-context'
            ? 'keeco-agent-context'
            : undefined;
    const patch = entryId ? result.composition.api.find((row) => row.id === entryId) : undefined;
    if (patch || key === 'conversion') {
      const configuration = { ...group(result, key), ...parsed.data };
      if (patch) patch.config = configuration as typeof patch.config;
      else
        result.composition.api.push({
          id: entryId!,
          config: configuration as NonNullable<typeof patch>['config']
        });
    }
    if (key === 'conversion') continue;
    const path = platformPluginSettings[key].path.split('.');
    let target = result as unknown as Values;
    for (const name of path.slice(0, -1)) target = target[name] as Values;
    const name = path.at(-1)!;
    target[name] = { ...((target[name] as Values) ?? {}), ...parsed.data };
  }
  const parsed = configSchema.safeParse(result);
  if (!parsed.success) throw new Error('配置字段或字段之间的约束不正确。');
  const runtime = parsed.data.runtime;
  if (runtime.leaseRenewIntervalMs && runtime.leaseRenewIntervalMs >= runtime.leaseTtlMs)
    throw new Error('续期间隔必须小于租约有效期。');
  return parsed.data;
}
export class PlatformPluginConfiguration {
  readonly box: SecretsBox | undefined;
  effective: AppConfig;
  get writable() {
    // Production must opt into an operator-owned persistent location rather
    // than silently saving settings in a disposable container/release layer.
    // Deployment environment comes from validated YAML configuration.
    return Boolean(
      this.box && (this.base.environment !== 'production' || this.base.pluginConfigurationFile)
    );
  }
  constructor(
    readonly filename: string,
    readonly base: AppConfig
  ) {
    // Online saves must never rely on the deterministic development key.
    this.box = base.secrets?.masterKey
      ? new SecretsBox({ ...base.secrets, masterKey: base.secrets.masterKey })
      : undefined;
    this.effective = base;
  }
  async read(): Promise<State> {
    let data: string;
    try {
      data = await readFile(this.filename, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, groups: {} };
      throw error;
    }
    if (!this.box) throw new Error('读取在线插件配置需要受控主密钥。');
    if (data.length > 1000000) throw new Error('插件配置超出上限。');
    return stateSchema.parse(JSON.parse(this.box.decrypt(data, aad)));
  }
  async load() {
    this.effective = apply(this.base, await this.read());
    sources.set(this.effective, this);
    return this.effective;
  }
  async view(key: PlatformPluginSettingsKey) {
    const state = await this.read();
    const desired = group(apply(this.base, state), key);
    const effective = group(this.effective, key);
    const publicSchema = z.toJSONSchema(schema(key), { io: 'input' });
    const properties = publicSchema.properties as Record<string, { writeOnly?: boolean }>;
    const redact = (values: Values) =>
      Object.fromEntries(
        Object.keys(properties)
          .filter((field) => !properties[field]?.writeOnly && values[field] !== undefined)
          .map((field) => [field, values[field]])
      );
    const project = (values: Values) =>
      Object.fromEntries(Object.keys(properties).map((field) => [field, values[field]]));
    return {
      scope: 'platform' as const,
      writable: this.writable,
      title: platformPluginSettings[key].title,
      schema: publicSchema,
      values: redact(desired),
      effectiveValues: redact(effective),
      configuredFields: Object.keys(state.groups[key] ?? {}),
      secretFieldsSet: Object.keys(properties).filter(
        (field) => properties[field]?.writeOnly && Boolean(desired[field])
      ),
      controlVersion: state.version,
      applyOutcome:
        JSON.stringify(project(desired)) === JSON.stringify(project(effective))
          ? ('applied' as const)
          : ('restart-required' as const)
    };
  }
  async change(
    key: PlatformPluginSettingsKey,
    values: Values,
    expectedVersion: number,
    validateOnly = false
  ) {
    if (!this.box || !this.writable)
      throw new Error('尚未配置受控主密钥或持久化配置路径，不能在线保存。');
    let lock;
    try {
      lock = await open(`${this.filename}.lock`, 'wx', 0o600);
    } catch {
      throw new Error('配置正在保存或配置目录不可写，请稍后重试或联系平台管理员。');
    }
    const temporary = `${this.filename}.${randomBytes(12).toString('hex')}.tmp`;
    try {
      const state = await this.read();
      if (state.version !== expectedVersion)
        throw new Error('配置已被其他管理员更新，请刷新后重试。');
      const next = { ...state.groups[key] };
      for (const [field, value] of Object.entries(values)) {
        if (!Object.hasOwn(platformPluginSettings[key].fields, field))
          throw new Error('配置包含未声明字段。');
        if (value === null) delete next[field];
        else next[field] = value;
      }
      state.groups[key] = next;
      apply(this.base, state);
      if (!validateOnly) {
        state.version++;
        const file = await open(temporary, 'wx', 0o600);
        try {
          await file.writeFile(this.box.encrypt(JSON.stringify(state), aad));
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temporary, this.filename);
      }
    } finally {
      await unlink(temporary).catch(() => {});
      await lock.close();
      await unlink(`${this.filename}.lock`);
    }
    return this.view(key);
  }
}
