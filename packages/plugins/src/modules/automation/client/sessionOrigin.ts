import type { SessionItemView } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { createdAutomationTaskId } from './sessionApproval';
export function automationLaunchPrompt(purpose: unknown) {
  return purpose === 'automation'
    ? '我想创建一个定时任务，请帮我确认要做的事、执行时间和所需权限。'
    : undefined;
}
export function automationOrigin(path: string, purpose: unknown) {
  if (!/^\/automations(?:\/|\?|$)/.test(path)) return;
  const url = new URL(path, 'https://keeco.invalid');
  if (url.pathname !== '/automations' && !url.pathname.startsWith('/automations/')) return;
  return {
    label: interfaceCopy('返回任务'),
    showBack: true,
    ...(purpose === 'automation'
      ? {
          heading: interfaceCopy('对话创建'),
          purpose,
          destination: (items: readonly SessionItemView[], sessionId: string) => {
            const id = createdAutomationTaskId(items, sessionId);
            return id ? '/automations/' + encodeURIComponent(id) + url.search : path;
          }
        }
      : {})
  };
}
