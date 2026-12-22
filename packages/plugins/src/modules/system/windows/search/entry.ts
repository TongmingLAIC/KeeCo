import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-search');
export default hostedPlugin('@keeco/plugins/windows-search', createDesktopPlugin);
