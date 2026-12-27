import type { PluginPlatformService } from '@keeco/plugin-platform';
import { nativePluginKey, ownedNativePlugin } from './cordis-native-executor.js';
import type { NativeTextOptions } from './cordis-native-text.js';
import { digestOf, pluginFail, PluginHttpError } from './plugin-http.js';

type Actor = { tenantId: string; userId: string };
const assetSchema = {
  type: 'object',
  title: '安装配置',
  description:
    '修改影响此安装的后续任务，已启动任务沿用原配置；权限撤销仍会检查。请先验证再保存，保存后查看生效、待启用或需重启状态。',
  properties: {
    configurationAsset: {
      type: 'string',
      title: 'Profile 配置（YAML）',
      format: 'multiline',
      description:
        '填写 YAML 条目列表：id 使用包内已有条目标识，config 使用插件说明声明的参数。空列表 [] 使用包默认配置。禁止填写可执行表达式或 API Key。'
    }
  },
  additionalProperties: false
};

/** Adapter over the existing installation service, not another lifecycle owner. */
export class CordisNativeManagement {
  constructor(
    readonly options: NativeTextOptions,
    readonly platform: PluginPlatformService
  ) {}

  async installation(actor: Actor, id: string) {
    const installation = await this.options.lifecycle.store.findInstallation(actor.tenantId, id);
    if (!installation || installation.revokedAt) throw pluginFail.notFound();
    const pkg = await this.options.lifecycle.store.findPackage(
      actor.tenantId,
      installation.packageId
    );
    if (!pkg || !Array.isArray(pkg.manifest['entries']) || !pkg.manifest['entries'].length)
      throw pluginFail.notFound();
    return { installation, pkg };
  }

  async installable(actor: Actor) {
    return (await this.options.lifecycle.store.listPackages(actor.tenantId))
      .filter(
        (pkg) =>
          pkg.status === 'available' &&
          pkg.trust === 'trusted' &&
          pkg.contentDigest &&
          Array.isArray(pkg.manifest['entries']) &&
          pkg.manifest['entries'].length
      )
      .map((pkg) => ({
        releaseHandle: `native:${pkg.id}`,
        packageKey: pkg.packageKey,
        name: `${pkg.sourceNamespace}/${pkg.packageKey} ${pkg.version}`,
        description: '安装后需配置并启用。'
      }));
  }

  async install(actor: Actor, release: string, key: string) {
    if (!(await this.installable(actor)).some((pkg) => pkg.releaseHandle === release))
      throw pluginFail.notFound();
    const result = await this.platform.install({
      tenantId: actor.tenantId,
      packageId: release.slice(7),
      scopeKind: 'tenant',
      scopeId: null,
      idempotencyKey: key
    });
    if (result.installation.packageId !== release.slice(7))
      throw pluginFail.conflict('该幂等键属于其他插件包。');
    return {
      operationHandle: `native:${result.installation.id}`,
      installationHandle: result.installation.id,
      releaseHandle: release,
      scope: { kind: 'tenant', tenantHandle: actor.tenantId },
      state: 'succeeded',
      currentStep: 'installed',
      progress: 100,
      reused: result.replayed,
      retryable: false,
      attemptCount: 1,
      evidence: {},
      createdAt: result.installation.createdAt,
      updatedAt: result.installation.updatedAt
    };
  }

  async configuration(actor: Actor, id: string) {
    const { installation, pkg } = await this.installation(actor, id);
    const asset =
      (await this.options.lifecycle.service.readConfigurationAsset(id, 'desired')) ?? '[]';
    const effective = await this.options.lifecycle.service.readConfigurationAsset(id, 'effective');
    const active = !!(await ownedNativePlugin(this.options, actor.tenantId, id));
    return {
      valuesAvailable: true,
      installationHandle: id,
      packageKey: pkg.packageKey,
      pluginKey: nativePluginKey(id),
      schemaDigest: digestOf(assetSchema),
      schema: assetSchema,
      bindings: [],
      configurationScope: 'tenant',
      configuration: {
        values: { configurationAsset: asset },
        present: true,
        scope: 'tenant',
        status:
          active && asset === effective
            ? 'active'
            : installation.desiredState === 'disabled'
              ? 'disabled'
              : 'checking',
        controlVersion: installation.controlVersion,
        configurationDigest: digestOf(asset),
        configuredFields: ['configurationAsset']
      },
      effective: {
        values: { configurationAsset: effective ?? '[]' },
        source: effective === undefined ? 'none' : 'tenant',
        resolutionDigest: digestOf(effective ?? '[]'),
        configuredFields: effective === undefined ? [] : ['configurationAsset'],
        overrideFields: [],
        inheritedFields: []
      }
    };
  }

  async asset(actor: Actor, id: string, values: unknown): Promise<string> {
    await this.installation(actor, id);
    if (!values || typeof values !== 'object' || Array.isArray(values))
      throw pluginFail.invalid('配置值必须是对象。');
    const fields = values as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== 'configurationAsset'))
      throw pluginFail.invalid('存在未知的配置字段。');
    const asset = fields['configurationAsset'];
    if (asset === undefined)
      return (await this.options.lifecycle.service.readConfigurationAsset(id, 'desired')) ?? '[]';
    if (asset === null || asset === '') return '[]';
    if (typeof asset !== 'string' || Buffer.byteLength(asset) > 1_000_000)
      throw pluginFail.invalid('Profile YAML 必须是字符串且不超过 1 MB。');
    return asset;
  }

  async validate(actor: Actor, id: string, values: unknown) {
    const asset = await this.asset(actor, id, values);
    await this.options.lifecycle.service.validateConfiguration(
      { tenantId: actor.tenantId, installationId: id },
      asset
    );
    return {
      status: 'active',
      configurationDigest: digestOf(asset),
      configuredFields: ['configurationAsset']
    };
  }

  async change(
    actor: Actor,
    id: string,
    action: 'configure' | 'enable' | 'disable' | 'reset',
    version: unknown,
    key: string,
    values?: unknown
  ) {
    await this.installation(actor, id);
    if (!Number.isSafeInteger(version) || Number(version) < 1)
      throw pluginFail.invalid('需要提供当前控制版本号。');
    const asset =
      action === 'reset'
        ? '[]'
        : action === 'configure'
          ? await this.asset(actor, id, values)
          : undefined;
    const outcome = await this.options.lifecycle.service[action === 'reset' ? 'configure' : action](
      {
        tenantId: actor.tenantId,
        installationId: id,
        expectedControlVersion: Number(version),
        idempotencyKey: key,
        ...(asset !== undefined ? { configurationAsset: asset } : {})
      }
    );
    if (outcome.kind === 'failed' || outcome.kind === 'rejected')
      throw new PluginHttpError(
        409,
        'plugin_management_conflict',
        `插件操作未完成（${outcome.fact.code} / ${outcome.fact.phase}）。`
      );
    return { ...(await this.configuration(actor, id)), applyOutcome: outcome.kind };
  }

  async versions(actor: Actor, id: string) {
    const { pkg } = await this.installation(actor, id);
    const available = (await this.options.lifecycle.store.listPackages(actor.tenantId))
      .filter(
        (row) =>
          row.sourceNamespace === pkg.sourceNamespace &&
          row.packageKey === pkg.packageKey &&
          row.status === 'available' &&
          row.trust === 'trusted' &&
          row.contentDigest
      )
      .map((row) => ({ packageId: row.id, version: row.version, current: row.id === pkg.id }));
    const history = (
      await this.options.pool.query(
        `SELECT v.id,p.version,v.created_at FROM plugin_installation_versions v
       JOIN plugin_packages p ON p.id=v.package_id WHERE v.installation_id=$1 ORDER BY v.created_at DESC`,
        [id]
      )
    ).rows;
    return { available, history };
  }

  async changeVersion(actor: Actor, id: string, body: Record<string, unknown>, key: string) {
    await this.installation(actor, id);
    if (
      !Number.isSafeInteger(body['expectedControlVersion']) ||
      Number(body['expectedControlVersion']) < 1
    )
      throw pluginFail.invalid('需要提供当前控制版本号。');
    const action = body['action'];
    if (action !== 'upgrade' && action !== 'rollback') throw pluginFail.invalid('版本操作无效。');
    const target = body[action === 'upgrade' ? 'targetPackageId' : 'rollbackVersionId'];
    if (typeof target !== 'string' || !target) throw pluginFail.invalid('需要指定目标版本。');
    const asset =
      body['values'] === undefined ? undefined : await this.asset(actor, id, body['values']);
    const result = await this.options.lifecycle.service.changeVersion({
      tenantId: actor.tenantId,
      installationId: id,
      expectedControlVersion: Number(body['expectedControlVersion']),
      idempotencyKey: key,
      ...(asset === undefined ? {} : { configurationAsset: asset }),
      ...(action === 'upgrade' ? { targetPackageId: target } : { rollbackVersionId: target })
    });
    if (result.kind === 'failed' || result.kind === 'rejected')
      throw pluginFail.conflict(`版本切换被拒绝（${result.fact.code}）。`);
    return { data: result };
  }

  async uninstall(actor: Actor, id: string, version: unknown) {
    const prior = await this.options.lifecycle.store.findInstallation(actor.tenantId, id);
    if (prior?.desiredState === 'uninstalled' && prior.revokedAt) return prior;
    const { installation } = await this.installation(actor, id);
    if (
      installation.desiredState !== 'disabled' ||
      this.options.bootstrap.installationGeneration(id)
    )
      throw pluginFail.conflict('卸载前请先停用并释放插件。');
    if (!Number.isSafeInteger(version) || Number(version) < 1)
      throw pluginFail.invalid('需要提供当前控制版本号。');
    const associations = await this.options.pool.query(
      "SELECT 1 FROM plugin_instance_associations WHERE installation_id=$1 AND state='active'",
      [id]
    );
    if (associations.rowCount) throw pluginFail.conflict('插件仍被运行中的实例占用。');
    return this.platform.uninstall(actor.tenantId, id, Number(version), '管理员通过 Cordis 卸载');
  }
}
