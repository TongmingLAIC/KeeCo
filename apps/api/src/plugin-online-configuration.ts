import { channelCredentialKey, type ChannelProvider } from '@keeco/channels';
import {
  isPlatformPluginSettingsKey,
  platformPluginConfiguration,
  type AppConfig
} from '@keeco/config';
import type { CredentialStore, PgCredentialStore } from '@keeco/credentials';
import {
  channelConfigurationVersion,
  channelProvider,
  mergeChannel,
  publicChannel
} from '@keeco/plugins/composition/messaging-applications';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { assertTenantContext, pluginFail, PluginHttpError, pluginProblem } from './plugin-http.js';

type Actor = { tenantId: string; userId: string };
export function onlinePluginConfigurationKey(document: {
  product: { sourceNamespace: string; packageKey: string };
}) {
  const { sourceNamespace, packageKey } = document.product;
  return sourceNamespace === 'bundled' &&
    (isPlatformPluginSettingsKey(packageKey) || channelProvider(packageKey))
    ? packageKey
    : undefined;
}
/** Online management for registered built-in Cordis resources. Community
 * installations continue through their existing versioned lifecycle owner. */
export function registerPluginOnlineConfiguration(
  app: FastifyInstance,
  options: {
    config: AppConfig;
    credentials: CredentialStore | null;
    writableCredentials: PgCredentialStore | null;
    authorize: (actor: Actor, permission: string) => Promise<boolean>;
    resolveActor: (request: FastifyRequest) => Actor | null;
  }
) {
  void app.register(async (scope) => {
    scope.setErrorHandler((error, request, reply) => {
      if (error instanceof PluginHttpError) return pluginProblem(reply, request, error);
      // Never echo validation input, connection strings or decryption errors.
      return reply.code(503).send({
        error: {
          code: 'plugin_configuration_unavailable',
          message: '配置存储或加密服务不可用，请联系平台管理员。'
        }
      });
    });
    const access = async (request: FastifyRequest) => {
      const actor = options.resolveActor(request);
      if (!actor)
        throw new PluginHttpError(401, 'plugin_management_permission_denied', '请先登录。');
      assertTenantContext(request, actor.tenantId);
      if (!(await options.authorize(actor, 'plugin.manage'))) throw pluginFail.denied();
      const key = (request.params as { key: string }).key;
      const provider = channelProvider(key);
      if (!provider && !isPlatformPluginSettingsKey(key)) throw pluginFail.notFound();
      const platform = await options.authorize(actor, 'platform.catalog.manage');
      if (!provider && !platform) throw pluginFail.denied();

      return { actor, key, provider };
    };
    const view = async (key: string, provider: ChannelProvider | undefined, actor: Actor) => {
      if (provider)
        return {
          ...publicChannel(
            provider,
            await options.credentials?.readRecord(actor.tenantId, channelCredentialKey(provider)),
            !!options.writableCredentials
          ),
          callbackPath: `/integrations/${encodeURIComponent(provider)}/tenants/${encodeURIComponent(actor.tenantId)}/events`
        };
      const store = platformPluginConfiguration(options.config);
      if (!store || !isPlatformPluginSettingsKey(key)) throw pluginFail.notConfigured();
      return store.view(key);
    };
    scope.get('/api/v1/plugin-configuration/online/:key', async (request) => {
      const { actor, key, provider } = await access(request);
      return view(key, provider, actor);
    });
    scope.post('/api/v1/plugin-configuration/online/:key', async (request) => {
      const { actor, key, provider } = await access(request);
      const parsed = z
        .strictObject({
          values: z.record(z.string(), z.unknown()),
          expectedControlVersion: z.number().int().positive(),
          validateOnly: z.boolean().default(false)
        })
        .safeParse(request.body);
      if (!parsed.success) throw pluginFail.invalid('需要配置字段和当前配置版本。');
      const { values, expectedControlVersion, validateOnly } = parsed.data;
      if (provider) {
        const store = options.writableCredentials;
        if (!store) throw pluginFail.notConfigured();
        const credentialKey = channelCredentialKey(provider);
        const legacy = await options.credentials?.readRecord(actor.tenantId, credentialKey);
        await store.modifyRecord(actor.tenantId, credentialKey, (current) => {
          const prior = current ?? legacy;
          if (channelConfigurationVersion(prior) !== expectedControlVersion)
            throw pluginFail.conflict('配置已更新，请刷新后重试。');
          const next = mergeChannel(provider, prior, values, pluginFail.invalid);
          return validateOnly ? undefined : next;
        });
        return view(key, provider, actor);
      }
      const store = platformPluginConfiguration(options.config);
      if (!store || !isPlatformPluginSettingsKey(key)) throw pluginFail.notConfigured();
      try {
        return await store.change(key, values, expectedControlVersion, validateOnly);
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        const safe = [
          '配置已被其他管理员更新，请刷新后重试。',
          '续期间隔必须小于租约有效期。',
          '配置字段或字段之间的约束不正确。',
          '配置包含未声明字段。',
          '配置正在保存或配置目录不可写，请稍后重试或联系平台管理员。',
          '尚未配置受控主密钥或持久化配置路径，不能在线保存。'
        ];
        if (safe.includes(message)) throw pluginFail.conflict(message);
        throw error;
      }
    });
  });
}
