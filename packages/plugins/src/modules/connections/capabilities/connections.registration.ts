import type { PluginRegistration } from '../../../composition/mount.js';
import type { RuntimePluginControls } from '@keeco/plugin-platform/composition/portable';
import { authMethodRegistration } from '@keeco/plugin-platform/composition';
import {
  connectionsProjection,
  createConnectionsPlugin,
  createDeviceCodeAuthMethod,
  createMcpAuthMethod,
  createOAuthPkceAuthMethod,
  createSecretInputAuthMethod
} from '../index.js';

export function connectionsRegistration(options: Parameters<typeof createConnectionsPlugin>[0]) {
  return {
    name: '@keeco/plugins/connections',
    projection: connectionsProjection,
    plugin: createConnectionsPlugin(options)
  } satisfies PluginRegistration;
}

export function webAuthMethods(controls: RuntimePluginControls | null) {
  return [
    authMethodRegistration(
      '@keeco/connections/auth-device-code',
      createDeviceCodeAuthMethod(),
      controls
    ),
    authMethodRegistration(
      '@keeco/connections/auth-oauth-pkce',
      createOAuthPkceAuthMethod(),
      controls
    ),
    authMethodRegistration(
      '@keeco/connections/auth-secret-input',
      createSecretInputAuthMethod(),
      controls
    ),
    authMethodRegistration('@keeco/connections/auth-mcp', createMcpAuthMethod(), controls)
  ];
}
