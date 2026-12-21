import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-share');
export default hostedPlugin('@keeco/plugins/windows-share', createDesktopPlugin);
