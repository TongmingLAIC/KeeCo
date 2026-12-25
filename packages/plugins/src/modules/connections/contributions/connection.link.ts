import { createPeerConnectionsPlugin } from '@keeco/connections';
import type { ConnectionLink } from '../../../composition/slots/connection.link.js';
import { createDeviceConnectorPlugin } from '../devices/index.js';

export default {
  order: 20,
  value: {
    peer: createPeerConnectionsPlugin,
    device: createDeviceConnectorPlugin
  } satisfies ConnectionLink
};
