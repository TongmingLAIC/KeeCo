import type { TrustedHttpOpenRequest } from '../../apps/mobile/src/trusted-abi.js';

export function mobileFeishuReply(
  request: TrustedHttpOpenRequest,
  {
    scope,
    blockConsent,
    eventTitle = '评审',
    taskTitle = '核对日程'
  }: { scope: string; blockConsent?: boolean; eventTitle?: string; taskTitle?: string }
): { status: number; json?: unknown } {
  const token = 'private-access-token';
  const issued = (access_token: string) => ({
    code: 0,
    token_type: 'Bearer',
    access_token,
    refresh_token: 'private-refresh-token',
    expires_in: 45,
    refresh_token_expires_in: 7200,
    scope
  });

  const url = new URL(request.url);
  const body = new URLSearchParams(request.body ?? '');
  const challenge = {
    device_code: 'private-device-code',
    user_code: 'USER-42',
    expires_in: 300,
    interval: 1
  };
  const json = (json: unknown) => ({ status: 200, json });
  switch (url.origin + url.pathname) {
    case 'https://accounts.feishu.cn/oauth/v1/app/registration':
      return json(
        body.get('action') === 'begin'
          ? challenge
          : { client_id: 'cli_phone', client_secret: 'private-client-secret' }
      );
    case 'https://accounts.feishu.cn/oauth/v1/device_authorization':
      if (
        blockConsent ||
        body.get('scope') !== scope ||
        request.headers['authorization'] !==
          'Basic ' + Buffer.from('cli_phone:private-client-secret').toString('base64')
      )
        return { status: 403 };
      return json({
        ...challenge,
        verification_uri_complete:
          'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=USER-42'
      });
    case 'https://accounts.feishu.cn/oauth/v3/token':
      return json(issued(body.get('grant_type') === 'refresh_token' ? 'rotated-private' : token));
    case 'https://open.feishu.cn/open-apis/authen/v1/user_info':
      return json({
        code: 0,
        data: { open_id: 'ou_user', tenant_key: 'tenant', name: '本机用户' }
      });
    case 'https://open.feishu.cn/open-apis/calendar/v4/calendars':
      return json({
        code: 0,
        data: {
          has_more: false,
          calendar_list: [{ calendar_id: 'main', summary: '日程', role: 'owner', type: 'primary' }]
        }
      });
    case 'https://open.feishu.cn/open-apis/calendar/v4/calendars/main/events/instance_view':
      return json({
        code: 0,
        data: {
          items: [
            {
              event_id: 'evt-1',
              summary: eventTitle,
              status: 'confirmed',
              start_time: { timestamp: url.searchParams.get('start_time') },
              end_time: { timestamp: url.searchParams.get('end_time') }
            }
          ]
        }
      });
    case 'https://open.feishu.cn/open-apis/task/v2/tasks':
      return json({
        code: 0,
        data: { items: [{ guid: 'guid', summary: taskTitle }], has_more: false }
      });
    default:
      return { status: 403 };
  }
}

/** Day fixtures are independent of the caller's time window, including both excluded boundaries. */
export function feishuDay(now: number, marker: string, updated = false) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const at = (minute: number) => {
    const t = new Date(midnight);
    t.setMinutes(minute);
    return { timestamp: String(t.getTime() / 1000) };
  };
  const event = (summary: string, start: number, end: number, status = 'confirmed') => ({
    event_id: 'evt-' + start,
    summary,
    status,
    start_time: at(start),
    end_time: at(end)
  });
  return {
    status: 200,
    json: {
      code: 0,
      data: {
        items: [
          event('昨天结束', -60, 0),
          event('晨会' + marker, 540, 570),
          event('旧评审', 800, 840, 'cancelled'),
          updated ? event('复盘' + marker, 930, 990) : event('评审' + marker, 900, 960),
          event('明日交接', 1440, 1470)
        ]
      }
    }
  };
}
