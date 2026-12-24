import {
  feishuRegistration,
  createFeishuAppAuthMethod,
  type FeishuApi
} from '../capabilities/collaboration.integration.js';
import { authMethodRegistration } from '../../../composition/connection-auth.js';
import { PluginUnavailableError } from '../../../libraries/unavailable.js';
import { mountFeishuConnection } from '../host/connection-routes.js';

declare module '../../../composition/slots/personal.connection.js' {
  interface PersonalConnectionOptions {
    readonly feishuConnectionApi?: FeishuApi;
  }
}
import { FEISHU_APP_REVISION } from '../calendar-releases.js';
import type { PersonalConnection } from '../../../composition/slots/personal.connection.js';

export default {
  order: 10,
  value: {
    id: 'feishu',
    aliases: ['feishu-calendar'],
    registration({ controls, option, actor, localOrigin, resolveSystemProxy }) {
      const api = option('feishuConnectionApi');
      return feishuRegistration({
        appAuth: authMethodRegistration(
          '@keeco/connections/auth-client-credentials',
          createFeishuAppAuthMethod(),
          controls ?? null
        ).plugin,
        kind: 'desktop',
        ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
        connection: { ...(api ? { api } : {}), localOrigin, actor }
      });
    },
    calendars(context) {
      function current() {
        const service = context.get('feishuConnection');
        if (!service) throw new PluginUnavailableError('飞书');
        return service;
      }
      return {
        calendar: {
          status: (...args) => current().status(...args),
          calendars: (...args) => current().calendars(...args),
          read: (...args) => current().read(...args),
          assertConnection: (...args) => current().assertConnection(...args)
        }
      };
    },
    routes(app, context, account, activate) {
      mountFeishuConnection(
        app,
        async (request) => {
          const current = context.get('feishuConnection');
          if (current || !request) return current;
          return (await activate?.(request)) ? context.get('feishuConnection') : undefined;
        },
        account
      );
    },
    async presentation(source) {
      const calendarSource = await source(FEISHU_APP_REVISION);
      return { localAccounts: true, ...(calendarSource ? { calendarSource } : {}) };
    }
  } satisfies PersonalConnection
};
