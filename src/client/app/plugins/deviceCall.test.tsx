import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { systemUI } from '@keeco/plugins/composition/system-ui';
import { createApplicationUI } from './runtime';

vi.mock('@keeco/shared/api/mobileDevice', async (importActual) => ({
  ...(await importActual<typeof import('@keeco/shared/api/mobileDevice')>()),
  mobileDeviceCapabilities: vi.fn(async () => ['code.copy']),
  performMobileDeviceAction: vi.fn()
}));

it('detaches interactive call details when their owning installation stops', async () => {
  const { key: pluginKey, version } = systemUI['android-sms'];
  const runtime = createApplicationUI({
    bindings: [{ pluginKey, version, active: true, generation: 'first' }]
  });
  const client = new QueryClient();
  await runtime.ready;
  const detail = (expanded: boolean, tool = 'device.sms.read') => (
    <QueryClientProvider client={client}>
      <UISurfaceProvider value={runtime.registry}>
        <SlotOutlet
          name="session.call"
          owner={{
            tool,
            identity: tool,
            sessionId: 'session',
            itemId: 'call',
            status: 'succeeded',
            expanded,
            result: { records: [{ redacted: true, ref: 'ref', body: '验证码 ****' }] }
          }}
        />
      </UISurfaceProvider>
    </QueryClientProvider>
  );
  const view = render(detail(false));
  try {
    view.rerender(detail(true, 'device.contacts.read'));
    expect(mobileDeviceCapabilities).not.toHaveBeenCalled();
    view.rerender(detail(true));
    await screen.findByRole('button', { name: '复制验证码' });
    expect(performMobileDeviceAction).not.toHaveBeenCalled();
    await act(() => runtime.reconcile({ bindings: [] }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '复制验证码' })).toBeNull());
  } finally {
    view.unmount();
    client.clear();
    await runtime.dispose();
  }
});
