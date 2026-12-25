import type { Context, Plugin } from '@keeco/cordis';
import { adaptLegacyConnector, type ProviderDefinition } from '@keeco/connections';
import {
  createTencentCliAuth,
  type TencentCliAuth,
  type TencentCliAuthOptions
} from './tencent-cli-auth.js';
import { createVaultTencentCliDriver } from './vault-driver.js';
import { createCaldavAuth, type CaldavAuthOptions } from './caldav-auth.js';
import { createCaldavConnector } from './caldav-connector.js';
export * from './tencent-cli-auth.js';
export * from './tencent-cli-driver.js';
export * from './vault-driver.js';
export * from './caldav-auth.js';
export * from './caldav-api.js';
export * from './caldav-connector.js';
const cliCommand = 'tencent-meeting';
export type TencentCliCalendarPort = Pick<
  TencentCliAuth,
  'status' | 'calendars' | 'read' | 'assertConnection'
>;
export type TencentCaldavPort = Pick<
  ReturnType<typeof createCaldavAuth>,
  'status' | 'calendars' | 'read' | 'assertConnection'
>;
export interface TencentMeetingConnection {
  cli: TencentCliAuth;
  calendar: ReturnType<typeof createCaldavAuth>;
}
declare module '@keeco/cordis' {
  interface Context {
    tencentMeetingConnection: TencentMeetingConnection;
  }
}

/** 腾讯会议提供方清单。 */
export function tencentMeetingProviderDefinition(): ProviderDefinition {
  return {
    id: 'tencent-meeting',
    title: '腾讯会议',
    appTypes: ['personal'],
    clientTypes: ['public'],
    // CLI 承载登录（受信内置工具）；CalDAV 秘密表单承载日历账号。
    authMethods: ['cli', 'secret-input'],
    scopes: {
      'meeting:read': { title: '读取会议与日历', dataClasses: ['personal-read'] }
    },
    endpoints: {
      origins: ['https://api.meeting.tencent.cn']
    },
    // CLI 凭据是加密档案束，没有 userinfo 端点：主体事实由认证方式
    // 留在尝试秘密里（引擎的降级读取路径）。
    hooks: { cliCommand }
  };
}

export function createTencentMeetingConnectionPlugin(options: {
  root: string;
  actor: TencentCliAuthOptions['actor'];
  driver?: TencentCliAuthOptions['driver'];
  calendarApi?: CaldavAuthOptions['api'];
}): Plugin.Object {
  return {
    name: 'keeco-connector-tencent-meeting',
    inject: ['connections', 'credentials'],
    provide: ['tencentMeetingConnection'],
    apply(ctx: Context) {
      const shared = { actor: options.actor, store: ctx.credentials, connections: ctx.connections };
      const cli = createTencentCliAuth({
        ...shared,
        driver: options.driver ?? createVaultTencentCliDriver(options.root, shared)
      });
      const calendar = createCaldavAuth(
        { ...shared, ...(options.calendarApi ? { api: options.calendarApi } : {}) },
        'tencent-meeting'
      );
      const caldav = createCaldavConnector('tencent-meeting', options.calendarApi);
      ctx.connections.register(cli.adapter);
      ctx.connections.register(caldav);
      // 新模型清单面（过渡桥 §13）：宿主要求声明 CLI 依赖。
      ctx.connections.provider(tencentMeetingProviderDefinition());
      ctx.connections.connector(
        adaptLegacyConnector(cli.adapter, {
          provider: 'tencent-meeting',
          hostRequirements: { cli: { name: cliCommand, versionRange: '*' } }
        })
      );
      ctx.connections.connector(adaptLegacyConnector(caldav, { provider: 'tencent-meeting' }));
      ctx.effect(() => async () => {
        calendar.dispose();
        await cli.dispose();
      });
      ctx.provide('tencentMeetingConnection', { cli, calendar });
    }
  };
}
