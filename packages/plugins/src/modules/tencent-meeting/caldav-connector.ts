import { calendarRange, withinCalendarMonth } from './meeting-range.js';
import { z } from 'zod';
import {
  personalOperations,
  requirePersonalGrant,
  ConnectorInvokeError,
  type PersonalConnectorDefinition
} from '@keeco/connections';
import {
  createCaldavApi,
  caldavLogin,
  caldavCredential,
  caldavProviders,
  type CaldavApi,
  type CaldavProvider
} from './caldav-api.js';
import { parseCaldavEvents } from './caldav-events.js';

export function createCaldavConnector(
  provider: CaldavProvider,
  api: CaldavApi = createCaldavApi(provider),
  now = () => new Date()
): PersonalConnectorDefinition {
  const { label } = caldavProviders[provider];
  return {
    id: `${provider}-calendar`,
    provider: provider,
    version: '1.0.0',

    operations: personalOperations(`${provider}-calendar`, [
      { id: 'list-calendars', title: '读取日历列表', effect: 'none', timeoutMs: 60000 },
      {
        id: 'read-events',
        version: '1.1.0',
        inputSchema: z.toJSONSchema(calendarRange),
        title: '读取日程',
        effect: 'none',
        timeoutMs: 60000
      }
    ]),
    invoke: requirePersonalGrant,
    personalGrant: {
      title: `${label}日历`,
      sessionAuthorization: 'app-password',
      accountSubject: (value) => caldavCredential.parse(value).principal,
      async connect(input) {
        const login = caldavLogin.parse(input);
        const result = await api.calendars(login);
        return { ...login, principal: result.principal };
      },
      accountLabel: (value) => caldavCredential.parse(value).username,
      async refresh() {
        // Calendar app passwords have no refresh grant; a proven 401 needs an explicit replacement.
        return { kind: 'expired' };
      },
      async updateCredential(value, input) {
        const previous = caldavCredential.parse(value),
          next = caldavLogin.parse(input);
        if (next.username !== previous.username)
          throw new ConnectorInvokeError(
            'caldav_identity_mismatch',
            '请使用原日历账号更新同步密码'
          );
        const result = await api.calendars(next, previous.principal);
        return { ...next, principal: result.principal };
      },
      async invoke(operation, value, input, context) {
        const credential = caldavCredential.parse(value);
        const revalidate = async () => {
          await context.authority?.revalidate();
        };
        await context.authority?.revalidate();
        if (operation === 'list-calendars') {
          z.object({}).strict().parse(input);
          const result = await api.calendars(
            credential,
            credential.principal,
            context.signal,
            revalidate
          );
          await context.authority?.revalidate();
          return { calendars: result.calendars };
        }
        if (operation !== 'read-events') throw new Error('日历操作无效');
        const request = calendarRange.refine(withinCalendarMonth).parse(input);
        const documents = await api.read(
          credential,
          request.calendarId,
          request.from,
          request.to,
          context.signal,
          revalidate
        );
        let result;
        try {
          result = parseCaldavEvents(documents, now().toISOString());
        } catch {
          throw new ConnectorInvokeError(
            'caldav_data_invalid',
            `${label}日程格式或循环展开结果无效，未更新已有日程`
          );
        }
        await context.authority?.revalidate();
        return result;
      }
    }
  };
}
