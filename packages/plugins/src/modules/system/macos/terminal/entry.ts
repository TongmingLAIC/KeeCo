import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-terminal');
export default hostedPlugin('@keeco/plugins/macos-terminal', createDesktopPlugin);
