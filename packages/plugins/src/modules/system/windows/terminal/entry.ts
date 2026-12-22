import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-terminal');
export default hostedPlugin('@keeco/plugins/windows-terminal', createDesktopPlugin);
