import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-linux-files');
export default hostedPlugin('@keeco/plugins/linux-files', createDesktopPlugin);
