import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import type { ApprovalRequest } from '@keeco/shared/pluginUI/permissionControl';
import androidPrint from '@keeco/plugins/system-android-print/icon.svg';
import androidAssistant from '@keeco/plugins/system-android-assistant/icon.svg';
import iosScreenTime from '@keeco/plugins/system-ios-screen-time/icon.svg';
import iosPrint from '@keeco/plugins/system-ios-print/icon.svg';
import androidDownloads from '@keeco/plugins/system-android-downloads/icon.svg';
import { DeviceActionIcon, DeviceReview } from './DeviceReview';

vi.mock('@keeco/shared/host/mobilePresentation', () => ({ androidPresentation: vi.fn() }));
vi.mock('@keeco/shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: async () => [
    'speech.recognize',
    'calendar.read',
    'access.read',
    'access.request'
  ],
  performMobileDeviceAction: vi.fn(async () => ({
    status: 'completed',
    data: {
      access: [
        { permission: 'microphone', state: 'granted' },
        { permission: 'speech', state: 'denied' }
      ]
    }
  }))
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const request: ApprovalRequest = {
  itemId: 'speech',
  runId: 'run',
  callId: 'call',
  requestDigest: 'digest',
  action: '识别语音',
  category: 'device',
  reason: '',
  changes: [],
  more: 0,
  device: { operation: 'speech.recognize', icon: 'mobile', fields: [], hint: '' }
};

it.each([
  ['print.pdf', false, iosPrint],
  ['assistant.request', true, androidAssistant],
  ['assistant.settings', true, androidAssistant],
  ['assistant.take', true, androidAssistant],
  ['screenTime.configure', false, iosScreenTime],
  ['screenTime.stop', false, iosScreenTime],
  ['print.pdf', true, androidPrint],
  ['print.jobs', true, androidPrint],
  ['print.cancel', true, androidPrint],
  ['downloads.start', true, androidDownloads],
  ['downloads.list', true, androidDownloads],
  ['downloads.cancel', true, androidDownloads]
] as const)('uses the system plugin icon for %s (Android %s)', (operation, android, icon) => {
  vi.mocked(androidPresentation).mockReturnValue(android);
  const { container } = render(<DeviceActionIcon device={{ ...request.device!, operation }} />);
  expect(container.querySelector('img')?.getAttribute('src')).toBe(icon);
});

it('keeps Android system dictation separate from the microphone permission of KeeCo', () => {
  vi.mocked(androidPresentation).mockReturnValue(true);
  render(<DeviceReview request={request} busy={false} onDecide={vi.fn()} />);
  expect(screen.queryByRole('button', { name: '系统权限' })).toBeNull();
  expect(performMobileDeviceAction).not.toHaveBeenCalled();
});

it('reviews both iOS permissions and opens only the denied permission without approving', async () => {
  vi.mocked(androidPresentation).mockReturnValue(false);
  const decide = vi.fn();
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <DeviceReview request={request} busy={false} onDecide={decide} />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '系统权限' }));
  expect(await screen.findByText('麦克风')).toBeTruthy();
  expect(screen.getByText('已允许')).toBeTruthy();
  expect(screen.getByText('未允许')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开系统设置' }));
  await waitFor(() =>
    expect(performMobileDeviceAction).toHaveBeenCalledWith('access.request', {
      permission: 'speech'
    })
  );
  expect(decide).not.toHaveBeenCalled();
  client.clear();
});
it('shows the calendar add-only grant in the review before a read', async () => {
  vi.mocked(androidPresentation).mockReturnValue(false);
  vi.mocked(performMobileDeviceAction).mockResolvedValueOnce({
    status: 'completed',
    data: { access: [{ permission: 'calendar', state: 'limited', limitedTo: 'add' }] }
  });
  const decide = vi.fn();
  const client = new QueryClient();
  const calendar = {
    ...request,
    device: { ...request.device!, operation: 'calendar.read' as const }
  };
  render(
    <QueryClientProvider client={client}>
      <DeviceReview request={calendar} busy={false} onDecide={decide} />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: '系统权限' }));
  await screen.findByText('仅可添加，无法读取');
  expect(decide).not.toHaveBeenCalled();
  expect(
    vi.mocked(performMobileDeviceAction).mock.calls.every(([op]) => op === 'access.read')
  ).toBe(true);
  client.clear();
});
