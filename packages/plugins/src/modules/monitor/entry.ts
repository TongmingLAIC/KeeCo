import type { Plugin } from '@keeco/cordis';
import { monitorProjection } from './public.js';

export { monitorPackage, monitorProjection } from './public.js';

declare module '@keeco/cordis' {
  interface Context {
    monitorPanel: { available: true };
  }
}

// The host owns the diagnostic service even when the account disables its panel.
export default {
  name: 'keeco-monitor-panel',
  inject: ['monitor'],
  apply(ctx) {
    ctx.provide(monitorProjection.uiService, { available: true });
  }
} satisfies Plugin.Object;
