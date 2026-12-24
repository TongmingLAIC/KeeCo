import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-files');
export default hostedPlugin('@keeco/plugins/windows-files', createDesktopPlugin);
