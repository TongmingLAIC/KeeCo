import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-notifications');
export default hostedPlugin('@keeco/plugins/windows-notifications', createDesktopPlugin);
