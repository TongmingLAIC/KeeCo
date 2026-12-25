import { createAuthMethodPlugin, type AuthMethodDefinition } from '@keeco/connections';
import type { PluginRegistration } from './mount.js';
import type { RuntimePluginControls } from './control.js';

const titles: Readonly<Record<string, string>> = {
  'device-code': '设备码授权',
  'oauth-pkce': '浏览器授权',
  'client-credentials': '应用身份授权',
  'secret-input': '凭据授权',
  cli: '命令行授权',
  mcp: 'MCP 授权'
};

/** Auth entries retain the same Cordis owner; only explicit management intent cancels attempts. */
export function authMethodRegistration(
  name: string,
  definition: AuthMethodDefinition,
  controls: RuntimePluginControls | null
): PluginRegistration {
  const key = `keeco.auth.${definition.id}`;
  const registration: PluginRegistration = {
    name,
    plugin: createAuthMethodPlugin(name, definition),
    ...(controls
      ? {
          projection: {
            key,
            version: '1.0.0',
            management: {
              name: titles[definition.id] ?? definition.id,
              consequence: '停用将取消正在进行的此类授权；已有连接保留。',
              href: '/settings/capabilities/plugins'
            }
          }
        }
      : {})
  };
  return controls
    ? controls.registration(key, registration, {
        initialize(ctx) {
          if (!ctx.connections.auth) throw new Error('authentication_host_unavailable');
          ctx.effect(() =>
            ctx.connections.auth!.controlMethod(
              definition.id,
              () => controls.authorizationSnapshot(key),
              { scopeKey: controls.scopeKey, key }
            )
          );
        },
        async disable(ctx) {
          if (!ctx.connections.auth) throw new Error('authentication_host_unavailable');
          await ctx.connections.auth.disableMethod(definition.id);
        },
        async enable(ctx) {
          if (!ctx.connections.auth) throw new Error('authentication_host_unavailable');
          ctx.connections.auth.enableMethod(definition.id);
        }
      })
    : registration;
}
