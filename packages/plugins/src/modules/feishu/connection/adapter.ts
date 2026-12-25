import { createFeishuNativeCalendarConnector } from '../provider/calendar.js';
import { invokeFeishuCalendar } from '../provider/calendar-protocol.js';
export { parseFeishuCalendarEvents } from '../provider/calendar-protocol.js';
import { ConnectorInvokeError, type PersonalConnectorDefinition } from '@keeco/connections';
import { createFeishuApi, feishuCredential, type FeishuApi } from './api.js';

/** Registered by the Feishu connector; consumers receive calendar data without credentials. */
export function createFeishuCalendarConnector(
  api: FeishuApi = createFeishuApi()
): PersonalConnectorDefinition {
  return {
    ...createFeishuNativeCalendarConnector(),
    personalGrant: {
      permissionModule: 'calendar',
      title: '飞书日历',
      async connect(input) {
        const credential = feishuCredential.parse(input);
        const verified = await api.identity(credential.accessToken);
        if (verified.subject !== credential.subject || verified.tenant !== credential.tenant)
          throw new Error('飞书账号与授权结果不一致');
        return { ...credential, ...verified };
      },
      accountLabel: (credential) => feishuCredential.parse(credential).label,
      async updateCredential(value, input) {
        const previous = feishuCredential.parse(value);
        const next = feishuCredential.parse(input);
        const verified = await api.identity(next.accessToken);
        if (
          next.clientId !== previous.clientId ||
          next.subject !== previous.subject ||
          next.tenant !== previous.tenant ||
          verified.subject !== previous.subject ||
          verified.tenant !== previous.tenant
        )
          throw new ConnectorInvokeError('feishu_identity_mismatch', '请使用原飞书账号重新授权');
        return { ...next, ...verified };
      },
      async refresh(value) {
        const previous = feishuCredential.parse(value);
        const scopes = new Set(previous.scopes);
        if (!scopes.has('offline_access') || previous.refreshExpiresAt <= api.now())
          return { kind: 'expired' };
        // A refresh token rotates once. An uncertain exchange must require fresh consent, not replay it.
        let next;
        try {
          next = await api.token(previous, {
            grant_type: 'refresh_token',
            refresh_token: previous.refreshToken,
            scope: [...scopes].join(' ')
          });
        } catch {
          return { kind: 'expired' };
        }
        if (
          next.subject !== previous.subject ||
          next.tenant !== previous.tenant ||
          next.scopes.some((scope) => !scopes.has(scope))
        )
          return { kind: 'expired' };
        return { kind: 'refreshed', credential: next };
      },
      async invoke(operation, value, input, context) {
        const credential = feishuCredential.parse(value);
        if (credential.expiresAt <= api.now() + 30_000)
          throw new ConnectorInvokeError('feishu_token_expired', '飞书授权已过期', true, true);
        return invokeFeishuCalendar(operation, input, {
          request: (path) => api.request(path, credential.accessToken, undefined, context.signal),
          now: api.now,
          revalidate: async () => {
            await context.authority?.revalidate();
          }
        });
      }
    }
  };
}
