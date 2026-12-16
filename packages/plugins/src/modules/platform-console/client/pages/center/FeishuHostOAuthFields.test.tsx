import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Form } from 'antd';
import { afterEach, describe, expect, it } from 'vitest';
import type { HostOAuthSettings } from '@keeco/shared/api';
import { FeishuHostOAuthFields } from './FeishuHostOAuthFields';
import type { HostOAuthFormValues } from './hostOAuthForm';

const emptySettings: HostOAuthSettings = {
  provider: 'feishu',
  enabled: false,
  hasClientSecret: false,
  hasEventVerificationToken: false,
  hasEventEncryptKey: false,
  messagingEnabled: false
};

afterEach(cleanup);

function TestForm({ settings = emptySettings }: { settings?: HostOAuthSettings }) {
  const [form] = Form.useForm<HostOAuthFormValues>();
  return (
    <Form<HostOAuthFormValues>
      form={form}
      layout="vertical"
      initialValues={{ enabled: false, clientId: 'cli-test', redirectUri: '' }}
    >
      <FeishuHostOAuthFields hostname="platform.example.org" form={form} settings={settings} />
    </Form>
  );
}

describe('FeishuHostOAuthFields', () => {
  it('asks for the callback address only after Feishu login is switched on', async () => {
    render(<TestForm />);
    expect(screen.queryByRole('textbox', { name: /OAuth 回调地址/ })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: '启用 OAuth 登录' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: /OAuth 回调地址/ })).toBeTruthy()
    );
  });

  it('shows bot messaging as unsupported with stored values read-only', () => {
    render(
      <TestForm
        settings={{ ...emptySettings, messagingEnabled: true, hasEventVerificationToken: true }}
      />
    );
    expect(screen.getByText('当前版本暂不支持')).toBeTruthy();
    expect(screen.getByText('开启（未生效）')).toBeTruthy();
    expect(screen.queryByLabelText('Verification Token')).toBeNull();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
  });
});
