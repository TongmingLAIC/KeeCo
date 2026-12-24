import { authorizationResultPage } from '@keeco/connections';

export function calendarCallbackPage(_provider: 'feishu', success: boolean) {
  return success
    ? authorizationResultPage('success', '飞书授权完成', '请返回 KeeCo 选择要同步的日历。')
    : authorizationResultPage('error', '飞书授权未完成', '请返回 KeeCo，重新连接飞书日历。');
}
export const feishuCallbackPage = (success: boolean) => calendarCallbackPage('feishu', success);
