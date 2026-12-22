import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-search');
export default hostedPlugin('@keeco/plugins/macos-search', createDesktopPlugin);
