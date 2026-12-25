import { join } from 'node:path';
import type { TencentCliDriver } from '../index.js';
import { createDesktopTencentMeetingPlugin } from '../host/device.js';
import { mountTencentMeetingConnection } from '../host/routes.js';
import type { PersonalConnection } from '../../../composition/slots/personal.connection.js';

declare module '../../../composition/slots/personal.connection.js' {
  interface PersonalConnectionOptions {
    /** Trusted host injection only, never populated from configuration or HTTP. */
    readonly agendaTencentCliDriver?: TencentCliDriver;
  }
}

export default {
  order: 30,
  value: {
    id: 'tencent-meeting',
    aliases: ['tencent-meeting-cli', 'tencent-meeting-calendar'],
    registration({ platform, directory, actor, option }) {
      if (platform !== 'desktop') return undefined;
      const driver = option('agendaTencentCliDriver');
      return {
        name: '@keeco/plugins/tencent-meeting',
        plugin: createDesktopTencentMeetingPlugin({
          root: join(directory, 'tencent-meeting-cli'),
          ...(driver ? { driver } : {}),
          actor
        })
      };
    },
    calendars(context) {
      return context.get('tencentMeetingConnection');
    },
    routes(app, context, account) {
      mountTencentMeetingConnection(app, () => context.get('tencentMeetingConnection'), account);
    }
  } satisfies PersonalConnection
};
