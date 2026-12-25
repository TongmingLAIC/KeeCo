import type { WebConnectorContribution } from '../../../composition/slots/web.connector.js';
import { createStarmapPlugin, starmapPackage } from '@keeco/plugins/starmap';
import { linkFactory } from '../host.js';

export default {
  order: 20,
  value: {
    provider: 'starmap',
    pairingPackage: () => (linkFactory('device') ? starmapPackage : undefined),
    link({ device, standardPluginsAvailable }) {
      const plugin = device && linkFactory('device')?.(device.trust, device.accountId);
      if (!plugin && !standardPluginsAvailable) return;
      return {
        name: starmapPackage,
        plugin: createStarmapPlugin(plugin ? { device: plugin } : {})
      };
    }
  } satisfies WebConnectorContribution
};
