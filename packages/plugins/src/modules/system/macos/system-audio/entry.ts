import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-system-audio');
export default hostedPlugin('@keeco/plugins/macos-system-audio', createDesktopPlugin);
