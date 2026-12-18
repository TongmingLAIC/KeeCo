import { HarnessOperationError } from '@keeco/harness';
import { localizedAssetField, parseResourceIcon } from '@keeco/contracts';
import type { Composition } from '@keeco/plugins/composition';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { bundledPluginCatalog } from './bundled-plugin-catalog.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { NativeTextOptions } from './cordis-native-text.js';
import { pluginFail, pluginProblem, idempotencyKey } from './plugin-http.js';

const fields = z.strictObject({
  form: z.enum(['NFC', 'NFKC']),
  casing: z.enum(['preserve', 'lower', 'upper'])
});
const defaultValues = fields.parse({ form: 'NFKC', casing: 'preserve' });
const overlay = z
  .array(z.strictObject({ id: z.literal('keeco-text-tools'), config: fields.partial().optional() }))
  .max(1);

/** Accept only the complete overlay understood by the editor. Never expose arbitrary asset bytes. */
export function readTextPluginConfiguration(asset: string) {
  try {
    const entries = overlay.safeParse(asset.trim() ? parse(asset) : []);
    return entries.success ? { ...defaultValues, ...entries.data[0]?.config } : null;
  } catch {
    return null;
  }
}

type Actor = { tenantId: string; userId: string; canManage: boolean };
type Native = NonNullable<CordisPluginDocument['native']>;
type InstallationFact = {
  id: string;
  changing: string | null;
  unresolved: boolean;
  cleanup: boolean;
  open_work: number;
  last_error: string | null;
};
type RuntimeCopy = { status: string; situation: string; note: string };
const foundationServices = new Set([
  'llm',
  'systemPrompt',
  'tools',
  'sessions',
  'sessionProjections',
  'agents',
  'agentLoop',
  'sessionPersistence',
  'loader'
]);
const readyWhenActive: Record<string, string> = {
  llm: '模型提供方与路由已就绪',
  tools: '工具调用服务已就绪',
  sessionPersistence: '会话记录存储可用',
  memory: '记忆服务可用',
  'keeco.memory': '记忆服务可用',
  KeeCoMem: '记忆服务可用'
};
function serviceKey(value: string) {
  return value
    .replace(/^@keeco\/(?:plugins\/)?/, '')
    .replace(/^keeco-/, '')
    .replace(/^harness\.core\./, '');
}
function publicFailure(value: string | null) {
  const text = value?.trim() ?? '';
  if (
    !text ||
    text.length > 40 ||
    /[/\\]|sha256:|https?:|secret|token|password|\bkey\b/i.test(text)
  )
    return null;
  return /[\u4e00-\u9fff]/.test(text) ? text : null;
}

function catalogIcon(value?: string) {
  // Opening the management inventory must not contact third-party publishers.
  const icon = parseResourceIcon(value);
  return icon && 'src' in icon && icon.src.startsWith('data:') ? { icon: icon.src } : {};
}

function profileRuntime(id: string, active: boolean): RuntimeCopy {
  const key = serviceKey(id);
  if (!active) return { status: '未确认加载', situation: '当前服务未确认加载', note: '' };
  return {
    status: '已加载',
    situation: readyWhenActive[id] ?? readyWhenActive[key] ?? '正常运行',
    note: ''
  };
}
function nativeState(
  native: Native,
  active: boolean,
  fact: InstallationFact | undefined
): RuntimeCopy {
  const openWork = Number(fact?.open_work ?? 0);
  if (fact?.cleanup) {
    if (active && native.desiredState === 'enabled' && fact.changing !== 'disable')
      return { status: '已加载', situation: '正常运行', note: '仍有资源待释放' };
    return { status: '停止未确认', situation: '资源释放尚未完成', note: '' };
  }
  if (
    fact?.changing === 'disable' ||
    native.observedState === 'releasing' ||
    (native.desiredState === 'disabled' && fact?.unresolved)
  )
    return {
      status: '停用中',
      situation: '等待调用结束',
      note: openWork > 0 ? `仍有 ${openWork} 项尚未结束` : '等待停止确认'
    };
  if (fact?.changing === 'enable' || native.observedState === 'activating')
    return { status: '启用中', situation: '等待加载确认', note: '' };
  if (active)
    return {
      status: '已加载',
      situation: fact?.changing === 'configure' ? '正在应用配置' : '正常运行',
      note: ''
    };
  if (native.observedState === 'failed') {
    const reported = publicFailure(fact?.last_error ?? null);
    return {
      status: '加载失败',
      situation: reported ?? '加载未完成',
      note: '检查配置与资源权限'
    };
  }
  if (
    native.desiredState === 'disabled' &&
    !fact?.unresolved &&
    native.observedState === 'installed_disabled'
  )
    return { status: '已停用', situation: '未接受新调用', note: '配置与记录保留' };
  return { status: '未确认加载', situation: '当前服务未确认加载', note: '' };
}

export function registerRuntimePluginGovernance(
  app: FastifyInstance,
  options: {
    pool: Pool;
    snapshot: Composition['snapshot'];
    documents(tenantId: string): Promise<readonly CordisPluginDocument[]>;
    runtime: NativeTextOptions | null;
    actor(request: FastifyRequest): Promise<Actor | null>;
  }
) {
  const path = '/api/v1/runtime-plugins/governance';
  const actorFor = async (request: FastifyRequest) => {
    const actor = await options.actor(request);
    if (!actor || (request.query as { tenantId?: string }).tenantId !== actor.tenantId)
      throw pluginFail.denied();
    return actor;
  };
  async function inventory(actor: Actor) {
    const snapshot = options.snapshot();
    const bundled = bundledPluginCatalog(snapshot);
    const profile = snapshot.map((row, i) => {
      const doc = bundled[i]!;
      const label = localizedAssetField(doc.product, 'name', 'zh-CN');
      const runtime = profileRuntime(row.runtime?.key ?? row.id, row.active);
      const key = serviceKey(row.runtime?.key ?? row.id);
      return {
        key: 'profile/' + row.id,
        identifier: row.runtime?.key ?? row.name,
        entryId: row.id,
        ...catalogIcon(doc.product.icon),
        name: row.runtime?.management?.name ?? (label === '未命名插件' ? row.name : label),
        source: '内置',
        publisher: 'KeeCo',
        version: row.runtime?.version ?? '随产品',
        ...runtime,
        permission: foundationServices.has(key) ? '基础服务' : '随产品提供',
        manageable: false,
        operations: [],
        capabilities: row.session?.capabilities ?? [],
        dependencies: row.session?.inject ?? [],
        native: undefined
      };
    });
    const documents = await options.documents(actor.tenantId);
    // Join diagnostics only to installation IDs already admitted by the Cordis catalog.
    const ids = [
      ...new Set(documents.flatMap((doc) => (doc.native ? [doc.native.installationId] : [])))
    ];
    const facts = ids.length
      ? (
          await options.pool.query<InstallationFact>(
            `SELECT i.id, i.last_error, (SELECT m.kind FROM plugin_management_operations m WHERE m.installation_id=i.id
         AND m.settled_at IS NULL ORDER BY m.started_at DESC LIMIT 1) AS changing,
         EXISTS(SELECT 1 FROM plugin_instance_associations a WHERE a.installation_id=i.id
           AND a.state <> 'released') AS unresolved,
         (SELECT count(*)::int FROM plugin_operation_resources r
           JOIN plugin_management_operations m ON m.operation_id=r.operation_id
           WHERE m.installation_id=i.id AND r.released_at IS NULL) AS open_work,
         EXISTS(SELECT 1 FROM plugin_cleanup_tasks c WHERE c.installation_id=i.id
           AND c.tenant_id=i.tenant_id AND c.completed_at IS NULL) AS cleanup
       FROM plugin_installations i WHERE i.tenant_id=$1 AND i.id=ANY($2::text[])`,
            [actor.tenantId, ids]
          )
        ).rows
      : [];
    const byId = new Map(facts.map((fact) => [fact.id, fact]));
    const toolsReady = profile.some(
      (row) => row.status === '已加载' && (row.entryId === 'tools' || row.name === '工具运行时')
    );
    const external = documents.map((doc) => {
      const n = doc.native;
      const active = doc.context.health === 'available';
      const manageable = Boolean(options.runtime && actor.canManage && n?.singleRoot && n.trusted);
      const state = n
        ? nativeState(n, active, byId.get(n.installationId))
        : profileRuntime(doc.product.packageKey, active);
      return {
        key: n ? 'native/' + n.installationId + '/' + n.entryId : doc.product.packageKey,
        identifier: n?.moduleName ?? doc.product.packageKey,
        entryId: n?.entryId ?? doc.product.packageKey.replace(/^harness\./, ''),
        ...catalogIcon(doc.product.icon),
        name: localizedAssetField(doc.product, 'name', 'zh-CN'),
        source: n
          ? doc.product.publisherOrigin === 'first-party'
            ? 'KeeCo 扩展'
            : '自建扩展'
          : '内置',
        publisher: doc.product.publisher,
        version: doc.release?.version ?? (n ? '未报告' : '随产品'),
        ...state,
        permission: n ? (n.singleRoot ? '当前企业' : '随所属安装管理') : '基础服务',
        manageable,
        capabilities: [],
        operations: n?.textConfiguration ? ['text.normalize'] : [],
        dependencies: n?.textConfiguration ? [`工具运行时${toolsReady ? ' · 已就绪' : ''}`] : [],
        native: n
      };
    });
    return [
      ...external.filter((row) => row.native),
      ...external.filter((row) => !row.native),
      ...profile
    ];
  }
  async function textConfig(n: Native) {
    const service = options.runtime!.lifecycle.service;
    const [desired, effective, times, apply] = await Promise.all([
      service.readConfigurationAsset(n.installationId, 'desired'),
      service.readConfigurationAsset(n.installationId, 'effective'),
      options.pool.query<{ desired_at: Date | null; effective_at: Date | null }>(
        'SELECT max(desired_at) AS desired_at,max(effective_at) AS effective_at FROM plugin_configuration_revisions WHERE installation_id=$1',
        [n.installationId]
      ),
      options.pool.query<{ result_kind: string | null; serving: boolean }>(
        `SELECT (SELECT result_kind FROM plugin_management_operations
            WHERE installation_id=$1 AND kind='configure' AND settled_at IS NOT NULL
            ORDER BY settled_at DESC LIMIT 1) AS result_kind,
          EXISTS(SELECT 1 FROM plugin_instance_associations
            WHERE installation_id=$1 AND state <> 'released') AS serving`,
        [n.installationId]
      )
    ]);
    const matchesEffective = effective !== undefined && (desired ?? '') === effective;
    const result = apply.rows[0]?.result_kind;
    return {
      desired: readTextPluginConfiguration(desired ?? ''),
      effective: effective === undefined ? null : readTextPluginConfiguration(effective),
      savedAt: times.rows[0]?.desired_at?.toISOString() ?? null,
      effectiveAt: times.rows[0]?.effective_at?.toISOString() ?? null,
      matchesEffective,
      pendingReason: matchesEffective
        ? null
        : result === 'restart-required'
          ? 'restart'
          : apply.rows[0]?.serving
            ? 'calls'
            : 'unconfirmed'
    };
  }
  const summary = ({ native, ...row }: Awaited<ReturnType<typeof inventory>>[number]) => ({
    ...row,
    enterprise: Boolean(native),
    textConfiguration: Boolean(options.runtime && native?.textConfiguration),
    controlVersion: native?.controlVersion ?? null
  });
  app.get(path, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    try {
      const rows = await inventory(await actorFor(request));
      return { entries: rows.map(summary), observedAt: new Date().toISOString() };
    } catch (error) {
      return pluginProblem(reply, request, error);
    }
  });
  app.get(path + '/detail', async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    try {
      const actor = await actorFor(request);
      const row = (await inventory(actor)).find(
        (r) => r.key === (request.query as { key?: string }).key
      );
      if (!row) throw pluginFail.notFound();
      const n = row.native;
      const history = n
        ? (
            await options.pool.query<{
              kind: string;
              result: string | null;
              at: Date;
              actor: string;
            }>(
              `SELECT m.kind,m.result_kind AS result,coalesce(m.settled_at,m.started_at) AS at,
                      coalesce(nullif(u.display_name,''),m.actor) AS actor
               FROM plugin_management_operations m JOIN plugin_installations i ON i.id=m.installation_id
               LEFT JOIN identity_users u ON u.id=m.actor AND u.tenant_id=i.tenant_id
               WHERE i.tenant_id=$1 AND i.id=$2 ORDER BY m.started_at DESC LIMIT 8`,
              [actor.tenantId, n.installationId]
            )
          ).rows
        : [];
      const configuration = options.runtime && n?.textConfiguration ? await textConfig(n) : null;
      // Concurrent changes invalidate the read (and its edit revision) as one unit.
      if (n && options.runtime) {
        const latest = await options.runtime.lifecycle.store.findInstallation(
          actor.tenantId,
          n.installationId
        );
        if (!latest || latest.revokedAt || latest.controlVersion !== n.controlVersion)
          throw pluginFail.conflict('插件状态已变化，请刷新。');
      }
      return { entry: summary(row), configuration, history, observedAt: new Date().toISOString() };
    } catch (error) {
      return pluginProblem(reply, request, error);
    }
  });
  const base = { key: z.string(), expectedControlVersion: z.number().int().positive() };
  const command = z.discriminatedUnion('action', [
    z.strictObject({ ...base, action: z.enum(['enable', 'disable']) }),
    z.strictObject({ ...base, action: z.literal('configure'), values: fields })
  ]);
  app.post(path, async (request, reply) => {
    reply.header('cache-control', 'private, no-store');
    try {
      const actor = await actorFor(request);
      if (!actor.canManage || !options.runtime) throw pluginFail.denied();
      const input = command.safeParse(request.body);
      if (!input.success) throw pluginFail.invalid('插件操作或配置字段无效。');
      const cmd = input.data;
      const row = (await inventory(actor)).find((r) => r.key === cmd.key);
      if (!row?.native || !row.manageable) throw pluginFail.denied();
      const n = row.native;
      let configurationAsset: string | undefined;
      if (cmd.action === 'configure') {
        if (!n.textConfiguration || !(await textConfig(n)).desired)
          throw pluginFail.invalid('当前配置无法在此编辑。');
        configurationAsset = stringify([{ id: n.entryId, config: cmd.values }]);
      }
      // The durable lifecycle service owns CAS, idempotent replay and publication/activation.
      const outcome = await options.runtime.lifecycle.service[cmd.action]({
        tenantId: actor.tenantId,
        actorId: actor.userId,
        installationId: n.installationId,
        expectedControlVersion: cmd.expectedControlVersion,
        idempotencyKey: idempotencyKey(request),
        ...(configurationAsset === undefined ? {} : { configurationAsset })
      });
      if (outcome.kind === 'failed' || outcome.kind === 'rejected')
        throw pluginFail.conflict('插件操作未确认，请刷新状态。');
      return { outcome: outcome.kind };
    } catch (error) {
      if (error instanceof HarnessOperationError) {
        const status =
          error.fact.code === 'control-version-conflict' || error.fact.code === 'owner-stale'
            ? 409
            : error.fact.code === 'permission-revoked' || error.fact.code === 'policy-rejected'
              ? 403
              : 422;
        return reply
          .code(status)
          .send({ error: { code: error.fact.code, message: '插件操作未确认，请刷新状态。' } });
      }
      return pluginProblem(reply, request, error);
    }
  });
}
