import { afterEach, expect, it, vi } from 'vitest';
import {
  bindMonitorRun,
  monitorDeliveryMs,
  observeMonitorReply,
  trackMonitorSubmission
} from './monitorDelivery';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('attributes only the first visible reply to the claimed input in this session', () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(125);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0));
  const receipt = { sessionId: 's', inputId: 'input' };
  trackMonitorSubmission(receipt, 100);
  trackMonitorSubmission(receipt, 120);
  bindMonitorRun('other', 'input', 'wrong');
  bindMonitorRun('s', 'input', 'run');
  observeMonitorReply('s', 'run');
  expect(monitorDeliveryMs('s', 'run')).toBeUndefined();
  visibility.mockReturnValue('visible');
  observeMonitorReply('other', 'run');
  observeMonitorReply('s', 'wrong');
  expect(monitorDeliveryMs('s', 'run')).toBeUndefined();
  clock.mockReturnValue(140);
  observeMonitorReply('s', 'run');
  clock.mockReturnValue(200);
  observeMonitorReply('s', 'run');
  expect(monitorDeliveryMs('s', 'run')).toBe(40);
  expect(monitorDeliveryMs('other', 'run')).toBeUndefined();
});
