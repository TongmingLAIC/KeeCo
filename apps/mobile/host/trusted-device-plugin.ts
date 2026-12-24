import { computerProjection } from '@keeco/plugins/computer/identity';
import { z } from 'zod';
import { mobileDeviceQuerySchema } from '@keeco/contracts/mobile-device-execution';
import { shippedDeclaration } from '@keeco/plugins/composition/portable';
import type { TrustedChatServices } from './trusted-chat-entries.js';
import type { TrustedPluginRegistry } from './trusted-plugin-registry.js';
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
  const describe = () => {
    if (!input.active()) throw new Error('device_plugin_disposed');
    return deviceExecutionDescriptionSchema.parse(
      parseDeviceExecutionJson(input.facility.describe())
    );
  };
  let incarnation: string | undefined;
  const host = await input.plugins.register('computer', {
    view: computerProjection,
    destination: '本机 Android 系统和指定应用信息',
    active: input.active,
    async probe() {
      // Mount before requesting OS access. An unconnected device can still open setup.
      describe();
    },
    async activate() {
      const query = shippedDeclaration('computer').capabilities.find(
        ({ id }) => id === 'computer.query'
      );
      if (!query) throw new Error('device_query_declaration_missing');
      const unregister = input.registerDeviceCapabilities([
        {
          name: query.id,
          description: query.description,
          display: { provider: 'Android', operation: query.title, summary: query.description },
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
    const binding = await host.scope(scope === 'query' ? 'computer.query' : undefined);
    if (probe() !== native) throw new Error('device_plugin_authority_changed');
    incarnation = native;
    return binding;
  }
  return {
    service: input.plugins.service,
    store: input.plugins.store,
    declarations: input.plugins.declarations,
    setup: () => host.scope('computer.query'),
    // Only the native test host offers a display. A query grant never grants observation.
    screen: () => verified('screen'),
    async current(capability?: string) {
      if (capability !== undefined && capability !== 'computer.query')
        throw new Error('plugin_host_unavailable');
      return verified(capability === 'computer.query' ? 'query' : 'connected');
    },
    resetNative() {
      incarnation = undefined;
    }
  };
}
