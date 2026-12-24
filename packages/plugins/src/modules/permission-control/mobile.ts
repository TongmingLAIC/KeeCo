import { permissionControlPlugin, permissionControlProjection } from './index.js';

export const createMobilePlugin = Object.assign(() => permissionControlPlugin, {
  standaloneView: { view: permissionControlProjection, destination: '/permission-control' }
});
