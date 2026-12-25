import type { Context, Plugin } from '@keeco/cordis';
import { mountAccountProvider } from '@keeco/connections';
import { createFeishuAuth, type FeishuAuth, type FeishuAuthOptions } from './auth.js';
import { createFeishuCalendarConnector } from './adapter.js';
export * from './auth.js';
export { createFeishuWebAuthorization, webChallenge } from './web-auth.js';
export * from './api.js';
export * from './adapter.js';
export * from './callback.js';
export type FeishuCalendarPort = Pick<
  FeishuAuth,
  'status' | 'calendars' | 'read' | 'assertConnection'
>;
declare module '@keeco/cordis' {
  interface Context {
    feishuConnection: FeishuAuth;
  }
}
export function createFeishuConnectionPlugin(
  options: Omit<FeishuAuthOptions, 'connections' | 'store'>
): Plugin.Object {
  return {
    name: 'keeco-connector-feishu',
    inject: ['connections', 'credentials'],
    provide: ['feishuConnection'],
    apply(ctx: Context) {
      const auth = createFeishuAuth({
        ...options,
        store: ctx.credentials,
        connections: ctx.connections
      });
      mountAccountProvider(ctx, 'feishu', [createFeishuCalendarConnector(options.api)]);
      ctx.effect(() => () => auth.dispose());
      ctx.provide('feishuConnection', auth);
    }
  };
}
