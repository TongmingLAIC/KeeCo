import { feishuResourcesApi } from '@keeco/plugins/feishu/client/resourceApi';
import { ApiError } from '@keeco/shared/api/errors';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FeishuCalendarField } from './FeishuCalendarField';

vi.mock('@keeco/plugins/feishu/client/resourceApi', () => ({
  feishuResourcesApi: { feishuCalendars: vi.fn(), feishuAuthorization: vi.fn() }
}));
vi.mock('./ExternalAuthorization', () => ({
  ExternalAuthorization: (props: {
    connectionId: string;
    appId: string;
    requestedScopes: string[];
    onAuthorized(value: unknown): void;
  }) => (
    <button
      onClick={() => props.onAuthorized({ connectionId: props.connectionId, appId: props.appId })}
    >
      完成授权 {props.requestedScopes.join(',')}
    </button>
  )
}));
beforeEach(() => vi.resetAllMocks());
afterEach(cleanup);
function mount(credentialChanged = false) {
  const onChange = vi.fn();
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <FeishuCalendarField
        installationId="installed-feishu"
        value="saved-calendar"
        label="日历"
        disabled={false}
        credentialChanged={credentialChanged}
        onChange={onChange}
      />
    </QueryClientProvider>
  );
  return onChange;
}
it('loads the effective account only on request and preserves existing selections absent from the response', async () => {
  vi.mocked(feishuResourcesApi.feishuCalendars).mockResolvedValue({
    calendars: [{ id: 'new-calendar', title: '团队日历' }]
  });
  const onChange = mount();
  expect(feishuResourcesApi.feishuCalendars).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '选择日历' }));
  const input = await screen.findByRole('combobox', { name: '日历' });
  expect(feishuResourcesApi.feishuCalendars).toHaveBeenCalledWith('installed-feishu');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.mouseDown(input);
  fireEvent.click(await screen.findByText('团队日历'));
  expect(onChange).toHaveBeenCalledWith('saved-calendar\nnew-calendar');
});
it('preserves draft selection on permission failure and supports retry', async () => {
  vi.mocked(feishuResourcesApi.feishuCalendars)
    .mockRejectedValueOnce(new ApiError(403, 'forbidden'))
    .mockResolvedValueOnce({ calendars: [] });
  const onChange = mount();
  fireEvent.click(screen.getByRole('button', { name: '选择日历' }));
  expect((await screen.findByRole('alert')).textContent).toContain('日程权限');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重新读取日历' }));
  await screen.findByRole('combobox', { name: '日历' });
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(onChange).not.toHaveBeenCalled();
});
it('does not load the previous account while a replacement authorization is pending', () => {
  mount(true);
  expect((screen.getByRole('button', { name: '选择日历' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(feishuResourcesApi.feishuCalendars).not.toHaveBeenCalled();
});
const authorization = {
  connectionId: '019a2dc0-0000-7000-8000-000000000001',
  providerAppId: '019a2dc0-0000-7000-8000-000000000002',
  authMethod: 'oauth-pkce' as const,
  identityKind: 'user' as const,
  status: 'active' as const,
  requestedScopes: ['calendar:calendar:read', 'calendar:calendar.event:read'],
  missingScopes: ['calendar:calendar.event:read'],
  expiresAt: null
};
it('requests the exact installed authorization and reloads calendars after consent', async () => {
  vi.mocked(feishuResourcesApi.feishuCalendars)
    .mockRejectedValueOnce(new ApiError(403, 'forbidden'))
    .mockResolvedValueOnce({ calendars: [{ id: 'saved-calendar', title: '我的日历' }] });
  vi.mocked(feishuResourcesApi.feishuAuthorization).mockResolvedValue(authorization);
  const onChange = mount();
  fireEvent.click(screen.getByRole('button', { name: '选择日历' }));
  fireEvent.click(await screen.findByRole('button', { name: '授权飞书日历' }));
  fireEvent.click(await screen.findByRole('button', { name: /完成授权/ }));
  await screen.findByRole('combobox', { name: '日历' });
  expect(feishuResourcesApi.feishuAuthorization).toHaveBeenCalledWith('installed-feishu');
  expect(feishuResourcesApi.feishuCalendars).toHaveBeenCalledTimes(2);
  expect(onChange).not.toHaveBeenCalled();
});
it('does not restart OAuth when provider scopes already cover the read', async () => {
  vi.mocked(feishuResourcesApi.feishuCalendars).mockRejectedValue(new ApiError(403, 'forbidden'));
  vi.mocked(feishuResourcesApi.feishuAuthorization).mockResolvedValue({
    ...authorization,
    missingScopes: []
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '选择日历' }));
  fireEvent.click(await screen.findByRole('button', { name: '授权飞书日历' }));
  await screen.findByText('飞书授权已具备日历范围，请检查日程权限与日历访问权限。');
  expect(screen.queryByRole('button', { name: /完成授权/ })).toBeNull();
  expect(feishuResourcesApi.feishuCalendars).toHaveBeenCalledTimes(1);
});

it('discards a calendar response after the selected authorization changes', async () => {
  let finish!: (value: { calendars: { id: string; title: string }[] }) => void;
  vi.mocked(feishuResourcesApi.feishuCalendars).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const client = new QueryClient();
  const tree = (changed: boolean) => (
    <QueryClientProvider client={client}>
      <FeishuCalendarField
        installationId="installed-feishu"
        value="saved-calendar"
        label="日历"
        disabled={false}
        credentialChanged={changed}
        onChange={() => {}}
      />
    </QueryClientProvider>
  );
  const view = render(tree(false));
  fireEvent.click(screen.getByRole('button', { name: '选择日历' }));
  await waitFor(() => expect(feishuResourcesApi.feishuCalendars).toHaveBeenCalledOnce());
  view.rerender(tree(true));
  view.rerender(tree(false));
  finish({ calendars: [{ id: 'previous-account', title: '旧账号日历' }] });
  await waitFor(() =>
    expect((screen.getByRole('button', { name: '选择日历' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  );
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('旧账号日历')).toBeNull();
});
