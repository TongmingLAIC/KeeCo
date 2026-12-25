import { z } from 'zod';
import { mobileDeviceQuerySchema } from '@keeco/contracts/mobile-device-execution';
import { shippedDeclaration } from '@keeco/plugins/composition/portable';
import type { TrustedChatServices } from './trusted-chat-entries.js';
import { mobileFeature, type TrustedPluginRegistry } from './trusted-plugin-registry.js';
import {
  deviceExecutionDescriptionSchema,
  parseDeviceExecutionJson,
  type TrustedDeviceExecutionFacility
} from '../src/trusted-device-execution.js';

export async function openTrustedDevicePlugin(input: {
  plugins: TrustedPluginRegistry;
  facility: TrustedDeviceExecutionFacility;
  active(): boolean;
  registerDeviceCapabilities: TrustedChatServices['registerDeviceCapabilities'];
}) {
  const provider = mobileFeature('deviceExecution');
  if (!provider || !input.plugins.supports(provider.domain))
    throw new Error('device_plugin_unavailable');
  const { domain, feature } = provider;
  const describe = () => {
    if (!input.active()) throw new Error('device_plugin_disposed');
    return deviceExecutionDescriptionSchema.parse(
      parseDeviceExecutionJson(input.facility.describe())
    );
  };
  let incarnation: string | undefined;
  const host = await input.plugins.register(domain, {
    view: feature.view,
    destination: feature.destination,
    active: input.active,
    async probe() {
      // Mount before requesting OS access. An unconnected device can still open setup.
      describe();
    },
    async activate() {
      const query = shippedDeclaration(domain).capabilities.find(({ id }) => id === feature.query);
      if (!query) throw new Error('device_query_declaration_missing');
      const unregister = input.registerDeviceCapabilities([
        {
          name: query.id,
          description: query.description,
          display: {
            provider: feature.provider,
            operation: query.title,
            summary: query.description
          },
          parameters: z.toJSONSchema(mobileDeviceQuerySchema),
          sideEffect: 'none'
        }
      ]);
      return async () => {
        unregister();
        incarnation = undefined;
        input.facility.control?.('disconnect');
      };
    }
  });
  async function verified(scope: 'query' | 'screen' | 'connected') {
    const probe = () => {
      const { capabilities, readQueries, incarnation } = describe();
      const supported =
        scope === 'query'
          ? readQueries
          : scope === 'screen'
            ? capabilities.available &&
              capabilities.observationModes.includes('image') &&
              capabilities.executionModes.includes('foreground')
            : capabilities.available || readQueries;
      if (
        !supported ||
        capabilities.permissionStates.some(
          (permission) => !['granted', 'not_applicable'].includes(permission.state)
        )
      )
        throw new Error('device_execution_unavailable');
      return incarnation;
    };
    const native = probe();
    if (incarnation && incarnation !== native) throw new Error('device_plugin_authority_changed');
    const binding = await host.scope(scope === 'query' ? feature.query : undefined);
    if (probe() !== native) throw new Error('device_plugin_authority_changed');
    incarnation = native;
    return binding;
  }
  return {
    service: input.plugins.service,
    store: input.plugins.store,
    declarations: input.plugins.declarations,
    query: () => verified('query'),
    setup: () => host.scope(feature.query),
    // Only the native test host offers a display. A query grant never grants observation.
    screen: () => verified('screen'),
    async current(capability?: string) {
      if (capability !== undefined && capability !== feature.query)
        throw new Error('plugin_host_unavailable');
      return verified(capability === feature.query ? 'query' : 'connected');
    },
    resetNative() {
      incarnation = undefined;
    }
  };
}
