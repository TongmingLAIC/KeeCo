import { hostedPlugin } from '@keeco/plugin-metadata/host';
import { desktopConnectionPlugin, type ExternalConnectionHost } from '../plugin-host.js';

export function createPlugin(host: ExternalConnectionHost) {
  return desktopConnectionPlugin('cursor', host);
}

export default hostedPlugin('@keeco/plugins/cursor', createPlugin);
