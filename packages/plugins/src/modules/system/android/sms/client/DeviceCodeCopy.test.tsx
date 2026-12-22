import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { DeviceCodeCopy } from './DeviceCodeCopy';

vi.mock('@keeco/shared/api/mobileDevice', () => ({
  mobileDeviceCapabilities: vi.fn(async () => ['code.copy']),
  performMobileDeviceAction: vi.fn(async () => ({ status: 'completed' }))
}));

it('checks the device only for masked messages and leaves copying to an explicit click', async () => {
  const client = new QueryClient();
  const message = { ref: 'message', redacted: true, body: '验证码 ****' };
  const { rerender } = render(
    <DeviceCodeCopy tool="workspace.files.read" result={{ records: [message] }} />,
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      )
    }
  );
  rerender(<DeviceCodeCopy tool="device.sms.read" result={{ records: [{ ref: 'other' }] }} />);
  expect(client.getQueryCache().getAll()).toHaveLength(0);
  expect(mobileDeviceCapabilities).not.toHaveBeenCalled();
  rerender(<DeviceCodeCopy tool="device.sms.read" result={{ value: { records: [message] } }} />);
  const button = await screen.findByRole('button', { name: '复制验证码' });
  expect(performMobileDeviceAction).not.toHaveBeenCalled();
  fireEvent.click(button);
  await screen.findByRole('button', { name: '已复制验证码' });
  expect(performMobileDeviceAction).toHaveBeenCalledWith('code.copy', {
    source: 'sms',
    ref: 'message'
  });
});
