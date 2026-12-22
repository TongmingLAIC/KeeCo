import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-system-audio');
export default hostedPlugin('@keeco/plugins/windows-system-audio', createDesktopPlugin);
