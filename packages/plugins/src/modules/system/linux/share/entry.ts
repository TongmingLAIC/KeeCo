import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-linux-share');
export default hostedPlugin('@keeco/plugins/linux-share', createDesktopPlugin);
