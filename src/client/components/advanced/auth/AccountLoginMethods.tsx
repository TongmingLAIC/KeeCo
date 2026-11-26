import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Form, Input, Modal, SaveButton } from '@keeco/components/basic/index';
import { apiCommand, apiGet, ApiError } from '@keeco/shared/api/index';
import { useAuth } from '@keeco/shared/auth/useCurrentUser';

interface LoginMethods {
  accountId: string;
  passwordEnabled: boolean;
  localDefault: boolean;
  external: Array<{ id: string; provider: string; clientId: string }>;
}

export function useAccountLoginMethods() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  return useQuery({
    queryKey: ['account-login-methods', user?.accountId ?? user?.id],
    queryFn: () => apiGet<LoginMethods>('/api/v1/account/login-methods', { tolerate401: true }),
    enabled: Boolean(user) && !user?.unavailableFeatures?.includes('accountLoginMethods'),
    retry: false
  });
}

export function AccountLoginMethods() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const methods = useAccountLoginMethods();
  const [operation, setOperation] = useState<'setup' | string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (user?.unavailableFeatures?.includes('accountLoginMethods')) return null;
  if (methods.isError)
    return (
      <section className="settings-detail-section" aria-label={interfaceCopy('登录方式')}>
        <h2>{interfaceCopy('登录方式')}</h2>
        <StatusNotice as="p" tone="error" role="alert">
          {interfaceCopy('登录方式读取失败')}
        </StatusNotice>
        <Button variant="outlined" onClick={() => void methods.refetch()}>
          {interfaceCopy('重试')}
        </Button>
      </section>
    );
  if (!methods.data || methods.data.localDefault) return null;
  const setup = operation === 'setup';
  const submit = async (values: { password: string }) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await apiCommand(
        setup ? '/api/v1/account/password/setup' : '/api/v1/account/login-methods/feishu/unlink',
        setup
          ? { newPassword: values.password }
          : { bindingId: operation, currentPassword: values.password },
        { tolerate401: true }
      );
      await methods.refetch();
      setOperation(null);
    } catch (cause) {
      const code = cause instanceof ApiError ? (cause.body as { code?: string })?.code : undefined;
      setError(
        code === 'fresh_authentication_required'
          ? '请重新使用飞书登录，并在五分钟内设置密码。'
          : code === 'invalid_password'
            ? '密码至少需要 8 个字符。'
            : '操作未完成，请检查密码或重新登录后再试。'
      );
    } finally {
      setBusy(false);
    }
  };
  const open = (value: string) => {
    setError('');
    setOperation(value);
  };
  return (
    <section className="settings-detail-section" aria-label={interfaceCopy('登录方式')}>
      <h2>{interfaceCopy('登录方式')}</h2>
      {methods.data.passwordEnabled && <p>{interfaceCopy('登录密码已设置')}</p>}
      {!methods.data.passwordEnabled && (
        <>
          <p className="settings-detail-help">
            {interfaceCopy('设置密码后，可使用账号登录名 ')}
            {user?.email}
            {interfaceCopy(' 和密码登录同一个账号。')}
          </p>
          <Button variant="outlined" onClick={() => open('setup')}>
            {interfaceCopy('设置登录密码')}
          </Button>
        </>
      )}
      {methods.data.external.map((binding) => (
        <div className="account-login-method-row" key={binding.id}>
          <span>
            {binding.provider === 'feishu' ? interfaceCopy('飞书') : binding.provider} ·{' '}
            {binding.clientId}
          </span>
          <Button
            variant="outlined"
            disabled={!methods.data!.passwordEnabled}
            onClick={() => open(binding.id)}
          >
            {interfaceCopy('解绑')}
          </Button>
        </div>
      ))}
      {!methods.data.passwordEnabled && methods.data.external.length > 0 && (
        <p className="settings-detail-help">
          {interfaceCopy('先设置密码，再解绑飞书，以保留可用的登录方式。')}
        </p>
      )}
      <Modal
        open={operation !== null}
        overlaySize="compact"
        destroyOnHidden
        footer={null}
        title={setup ? interfaceCopy('设置登录密码') : interfaceCopy('解绑飞书')}
        closable={!busy}
        mask={{ closable: !busy }}
        onCancel={() => setOperation(null)}
      >
        <Form key={operation} layout="vertical" onFinish={submit}>
          <p>
            {setup
              ? interfaceCopy('需要最近五分钟内的飞书登录验证。')
              : interfaceCopy('验证账号密码后解绑。其他设备上的登录会失效，账号和数据保留。')}
          </p>
          <Form.Item
            name="password"
            label={setup ? interfaceCopy('新密码') : interfaceCopy('账号密码')}
            rules={[{ required: true }, ...(setup ? [{ min: 8 }] : [])]}
          >
            <Input.Password
              autoComplete={setup ? 'new-password' : 'current-password'}
              maxLength={256}
              disabled={busy}
            />
          </Form.Item>
          {setup && (
            <Form.Item
              name="confirmation"
              label={interfaceCopy('确认密码')}
              dependencies={['password']}
              rules={[
                { required: true },
                ({ getFieldValue }) => ({
                  validator: (_, value) =>
                    value === getFieldValue('password')
                      ? Promise.resolve()
                      : Promise.reject(new Error('两次密码不一致'))
                })
              ]}
            >
              <Input.Password autoComplete="new-password" maxLength={256} disabled={busy} />
            </Form.Item>
          )}
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
          <SaveButton variant="solid" danger={!setup} htmlType="submit" loading={busy}>
            {setup ? interfaceCopy('保存密码') : interfaceCopy('确认解绑')}
          </SaveButton>
        </Form>
      </Modal>
    </section>
  );
}
