import { ZodError } from 'zod';
import {
  ConnectionInvokeError,
  ConnectorInvokeError,
  EgressError,
  type ConnectorDefinition
} from '@keeco/connections';
import {
  feishuCalendarOperations,
  feishuCalendarTooManyInstances,
  invokeFeishuCalendar
} from './calendar-protocol.js';

function calendarApiError(code: number): ConnectorInvokeError {
  if ([981003, 1061044, 1061007].includes(code))
    return new ConnectorInvokeError(
      'feishu_calendar_not_found',
      '飞书日历不存在或链接无效，请确认后重试。'
    );
  if ([99991672, 99991679].includes(code))
    return new ConnectorInvokeError(
      'feishu_scope_missing',
      '飞书账号未授予日历读取权限，请在插件详情中重新授权日历访问权限。'
    );
  if (code === 981004)
    return new ConnectorInvokeError(
      'feishu_permission_denied',
      '飞书拒绝了读取请求，当前账号没有该日历的访问权限。'
    );
  if (code === 99991400)
    return new ConnectorInvokeError('feishu_rate_limited', '飞书请求过于频繁，请稍后重试。');
  // 193103 must stay unreachable behind the 31-day input cap; map it anyway
  // so a platform change cannot surface as a retryable failure.
  if (code === 193103)
    return new ConnectorInvokeError(
      'feishu_calendar_range_too_long',
      '该时间范围超出飞书日历的查询限制，请缩小时间范围后重试。'
    );
  if (code === 193104) return feishuCalendarTooManyInstances();
  return new ConnectorInvokeError('feishu_request_failed', '飞书日历读取失败，请稍后重试。');
}

export function createFeishuNativeCalendarConnector(): ConnectorDefinition {
  return {
    id: 'feishu-calendar',
    provider: 'feishu',
    version: '2.0.0',
    operations: feishuCalendarOperations,
    async invoke(operation, input, exec) {
      exec.signal.throwIfAborted();
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new ConnectorInvokeError('feishu_invalid_input', '日历请求参数不合法。');
      try {
        return await invokeFeishuCalendar(operation, input as Record<string, unknown>, {
          now: () => Date.now(),
          revalidate: async () => {
            exec.signal.throwIfAborted();
          },
          async request(path) {
            exec.signal.throwIfAborted();
            const response = await exec.fetch(`https://open.feishu.cn/open-apis/${path}`, {
              method: 'GET',
              signal: exec.signal,
              headers: { accept: 'application/json', 'user-agent': 'KeeCo' }
            });
            exec.signal.throwIfAborted();
            if (response.status !== 200) {
              const body = (await response.json().catch(() => null)) as Record<
                string,
                unknown
              > | null;
              throw calendarApiError(typeof body?.code === 'number' ? body.code : 0);
            }
            const raw: unknown = await response.json();
            exec.signal.throwIfAborted();
            if (!raw || typeof raw !== 'object' || Array.isArray(raw))
              throw new Error('feishu_response_invalid');
            const envelope = raw as Record<string, unknown>;
            if (envelope.code !== 0)
              throw calendarApiError(typeof envelope.code === 'number' ? envelope.code : 0);
            return envelope;
          }
        });
      } catch (error) {
        if (error instanceof EgressError && error.code === 'egress_audit_failed') throw error;
        exec.signal.throwIfAborted();
        if (error instanceof ZodError)
          throw new ConnectorInvokeError(
            'feishu_invalid_input',
            '日历参数格式无效，请检查时间格式（ISO 8601，支持 Z 或 +08:00）和日历 ID。'
          );
        if (
          error instanceof ConnectorInvokeError ||
          error instanceof ConnectionInvokeError ||
          error instanceof EgressError
        )
          throw error;
        throw new ConnectorInvokeError(
          'feishu_request_failed',
          '飞书日历读取失败，请检查授权或稍后重试。'
        );
      }
    }
  };
}
