import { hostedPlugin } from '@keeco/plugin-metadata/host';
import { desktopConnectionPlugin, type ExternalConnectionHost } from '../plugin-host.js';

export function createPlugin(host: ExternalConnectionHost) {
  return desktopConnectionPlugin('deepseek-harness', host);
}

export default hostedPlugin('@keeco/plugins/deepseek-harness', createPlugin);
