import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-linux-notifications');
export default hostedPlugin('@keeco/plugins/linux-notifications', createDesktopPlugin);
