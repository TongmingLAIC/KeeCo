import { hostedPlugin, nativeHostPlugin } from '@keeco/plugin-metadata/host';
export const createDesktopPlugin = nativeHostPlugin('keeco-system-windows-computer');
export default hostedPlugin('@keeco/plugins/windows-computer', createDesktopPlugin);
