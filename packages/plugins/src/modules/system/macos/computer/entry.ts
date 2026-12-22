import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-macos-computer');
export default hostedPlugin('@keeco/plugins/macos-computer', createDesktopPlugin);
