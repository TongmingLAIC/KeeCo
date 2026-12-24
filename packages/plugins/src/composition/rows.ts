import { agentContextConfigSchema, agentContextPlugin } from '@keeco/agent-context';
import {
  createAccountIdentityPlugin,
  createTeamSpacesPlugin,
  type AccountIdentityOptions
} from '@keeco/identity';
import { GovernedGatewayKeyServiceHost } from '@keeco/model-gateway';
import { monitorPlugin } from '@keeco/monitor';
import { createTagsPlugin, type TagsServiceDeps } from '@keeco/tags';
import type { Pool } from 'pg';
import type { PluginRegistration } from './mount.js';

export function monitorRegistration(capacity: number): PluginRegistration {
  return {
    name: '@keeco/monitor',
    plugin: monitorPlugin,
    config: { capacity }
  };
}

export function agentContextRegistration(config: unknown = {}): PluginRegistration {
  return {
    name: '@keeco/agent-context',
    plugin: agentContextPlugin,
    config: agentContextConfigSchema.parse(config)
  };
}

export function accountIdentityRegistration(
  pool: Pool,
  options: AccountIdentityOptions
): PluginRegistration {
  return {
    name: '@keeco/identity/account-identity',
    plugin: createAccountIdentityPlugin(pool, options)
  };
}

export function teamSpacesRegistration(pool: Pool): PluginRegistration {
  return {
    name: '@keeco/identity/team-spaces',
    plugin: createTeamSpacesPlugin(pool)
  };
}

export function tagsRegistration(deps: TagsServiceDeps): PluginRegistration {
  return { name: '@keeco/tags', plugin: createTagsPlugin(deps), config: {} };
}

export function governedGatewayKeysRegistration(
  deps: ConstructorParameters<typeof GovernedGatewayKeyServiceHost>[1]
): PluginRegistration {
  return {
    name: '@keeco/model-gateway/governed-keys',
    plugin: {
      name: 'keeco-gateway-governed-keys',
      apply(ctx) {
        const host = new GovernedGatewayKeyServiceHost(ctx, deps);
        ctx.effect(() => () => host.release(), 'keeco-gateway-governed-keys');
      }
    }
  };
}
