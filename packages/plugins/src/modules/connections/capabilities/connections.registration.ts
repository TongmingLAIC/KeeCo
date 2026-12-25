import type { PluginRegistration } from '../../../composition/mount.js';
import type { RuntimePluginControls } from '../../../composition/control.js';
import { authMethodRegistration } from '../../../composition/connection-auth.js';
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
