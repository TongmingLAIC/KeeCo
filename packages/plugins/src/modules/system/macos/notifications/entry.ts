import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-notifications');
export default hostedPlugin('@keeco/plugins/macos-notifications', createDesktopPlugin);
