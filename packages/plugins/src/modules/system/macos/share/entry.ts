import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-share');
export default hostedPlugin('@keeco/plugins/macos-share', createDesktopPlugin);
