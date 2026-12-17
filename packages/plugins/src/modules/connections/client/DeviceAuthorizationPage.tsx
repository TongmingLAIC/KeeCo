import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ContentState } from '@keeco/components/basic/ContentState';
import { withHostFeature } from '@keeco/components/advanced/HostFeatureBoundary';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Check, Laptop, ShieldCheck } from 'lucide-react';
import { Alert, Button, KeeCoLogo } from '@keeco/components/basic';
import { apiRequest } from '@keeco/shared/api/client';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { useAuth } from '@keeco/shared/auth';
import { useAuthChallenge } from '@keeco/shared/auth/authChallengeContext';
import './DeviceAuthorization.css';

type Preview = { deviceName: string; accountId: string; displayName: string; expiresAt: string };
function DeviceAuthorizationPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { status, user } = useAuth();
  const { requestLogin } = useAuthChallenge();
  const [incoming] = useState(() => new URLSearchParams(window.location.hash.slice(1)));
  const [code] = useState(() => {
    const value = (incoming.get('code') ?? '').replace(/[\s-]/g, '').toUpperCase();
    return /^[A-Z0-9]{16}$/.test(value) ? value : '';
  });
  const [enterpriseCode] = useState(() => {
    const value = incoming.get('enterprise') ?? '';
    return /^[A-Za-z0-9-]{1,128}$/.test(value) ? value : '';
  });
  const [membership, setMembership] = useState<'invited' | 'existing' | null>(null);
  const [approved, setApproved] = useState<Preview | null>(null);
  const [needsInspection, requireInspection] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const working = useRef(false);
  const organization = useQuery({
    queryKey: ['enterprise-invitation', enterpriseCode],
    enabled: !!enterpriseCode && status === 'authenticated',
    retry: false,
    gcTime: 0,
    queryFn: () =>
      apiRequest<{ organizationName: string }>('/api/public/v1/enterprise-codes/resolve', {
        query: { code: enterpriseCode }
      })
  });
  const device = useQuery({
    queryKey: ['device-authorization-preview', code, user?.accountId],
    enabled: status === 'authenticated' && !!code && (!enterpriseCode || !!membership) && !approved,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    queryFn: ({ signal }) =>
      apiRequest<Preview>('/api/v1/account/device-authorization/inspect', {
        method: 'POST',
        body: { code },
        signal
      })
  });
  const preview = !needsInspection && !device.isFetching && device.isSuccess ? device.data : null;
  const signedInAccount = user?.name || user?.email;
  useEffect(() => {
    // Remove bearer invitation text from the address bar; it stays in this flow only.
    if (window.location.hash)
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search
      );
  }, []);
  const run = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '授权未完成，请重试。');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  const confirmDevice = () => {
    if (!preview || approved) return;
    return run(async () => {
      try {
        setApproved(
          await apiRequest<Preview>('/api/v1/account/device-authorization/approve', {
            method: 'POST',
            body: { code, confirmAccountId: preview.accountId }
          })
        );
      } catch (cause) {
        if (cause instanceof ApiError && [401, 409].includes(cause.status)) requireInspection(true);
        throw cause;
      }
    });
  };
  return (
    <main className="device-authorization-page">
      <header className="device-authorization-brand">
        <KeeCoLogo wordmark />
      </header>
      <section className="device-authorization-panel" aria-labelledby="device-authorization-title">
        <div className="device-authorization-heading" aria-live="polite">
          <div
            className={`device-authorization-symbol${approved ? ' is-complete' : ''}`}
            aria-hidden="true"
          >
            {approved ? <Check size={30} /> : <Laptop size={30} />}
          </div>
          <h1 id="device-authorization-title">
            {approved
              ? interfaceCopy('授权已完成')
              : preview
                ? interfaceCopy('确认设备授权')
                : interfaceCopy(
                    enterpriseCode && !membership ? '加入企业' : code ? '设备授权' : '当前浏览器'
                  )}
          </h1>
        </div>
        {error && <Alert type="error" title={interfaceCopy(error)} />}
        {membership && (
          <StatusNotice as="p" tone={membership === 'invited' ? 'success' : 'info'} role="status">
            {interfaceCopy(
              membership === 'invited' ? '加入申请已提交，等待企业审核。' : '你已是该企业成员。'
            )}
          </StatusNotice>
        )}
        {status === 'loading' ? (
          <ContentState busy title={interfaceCopy('正在读取登录状态…')} />
        ) : status !== 'authenticated' ? (
          <div className="device-authorization-action">
            <Button type="primary" onClick={() => requestLogin('manual')}>
              {interfaceCopy('登录 KeeCo 继续')}
            </Button>
          </div>
        ) : enterpriseCode && !membership ? (
          <div className="connection-scan-form">
            {organization.isPending ? (
              <StatusNotice as="p" tone="loading" role="status">
                {interfaceCopy('正在核验企业邀请…')}
              </StatusNotice>
            ) : organization.isError ? (
              <>
                <Alert type="error" title={interfaceCopy('企业邀请无效、已过期或暂不可用')} />
                <Button variant="outlined" onClick={() => void organization.refetch()}>
                  {interfaceCopy('重试')}
                </Button>
              </>
            ) : (
              <>
                <dl className="device-authorization-facts">
                  <div>
                    <dt>{interfaceCopy('企业')}</dt>
                    <dd>{organization.data.organizationName}</dd>
                  </div>
                  <div>
                    <dt>{interfaceCopy('站点')}</dt>
                    <dd>{window.location.origin}</dd>
                  </div>
                  {signedInAccount && (
                    <div>
                      <dt>{interfaceCopy('使用账号')}</dt>
                      <dd>{signedInAccount}</dd>
                    </div>
                  )}
                </dl>
                <Button
                  type="primary"
                  loading={busy}
                  onClick={() =>
                    void run(async () => {
                      try {
                        await apiRequest('/api/v1/enterprise-codes/redeem', {
                          method: 'POST',
                          body: { code: enterpriseCode }
                        });
                        setMembership('invited');
                      } catch (cause) {
                        if (cause instanceof ApiError && apiProblemCode(cause) === 'already_member')
                          setMembership('existing');
                        else throw cause;
                      }
                    })
                  }
                >
                  {interfaceCopy('申请加入')}
                </Button>
              </>
            )}
          </div>
        ) : !code ? (
          <div className="device-authorization-action">
            {!membership && (
              <StatusNotice as="span" tone="success">
                {interfaceCopy('已登录')}
              </StatusNotice>
            )}
            <Button variant="outlined" href="/profile/devices">
              {interfaceCopy(membership ? '查看企业与设备连接' : '管理登录设备')}
            </Button>
          </div>
        ) : approved ? (
          <div className="device-authorization-success">
            <dl className="device-authorization-facts">
              <div>
                <dt>{interfaceCopy('已授权设备')}</dt>
                <dd>{approved.deviceName}</dd>
              </div>
              <div>
                <dt>{interfaceCopy('使用账号')}</dt>
                <dd>{approved.displayName}</dd>
              </div>
            </dl>
            <div className="device-authorization-completion">
              <p>{interfaceCopy('返回 KeeCo 应用完成连接。')}</p>
              <Button type="primary" href="/profile/devices">
                {interfaceCopy('查看设备连接')}
                <ArrowUpRight size={16} aria-hidden="true" />
              </Button>
            </div>
          </div>
        ) : preview ? (
          <>
            <dl className="device-authorization-facts">
              <div>
                <dt>{interfaceCopy('连接设备')}</dt>
                <dd>{preview.deviceName}</dd>
              </div>
              <div>
                <dt>{interfaceCopy('使用账号')}</dt>
                <dd>{preview.displayName}</dd>
              </div>
            </dl>
            <div className="device-authorization-scope">
              <p>{interfaceCopy('此设备将用你的账号访问有权限的会话和企业资源。')}</p>
              <p>{interfaceCopy('用量和费用按实际使用计算。')}</p>
            </div>
            <div className="device-authorization-action">
              <Button type="primary" loading={busy} onClick={() => void confirmDevice()}>
                {interfaceCopy('确认授权此设备')}
              </Button>
            </div>
          </>
        ) : device.isFetching ? (
          <StatusNotice as="p" tone="loading" role="status">
            {interfaceCopy('正在核验设备…')}
          </StatusNotice>
        ) : (
          <>
            {device.isError && <Alert type="error" title={interfaceCopy(device.error.message)} />}
            <div className="device-authorization-action">
              <Button
                variant="outlined"
                onClick={async () => {
                  setError('');
                  if ((await device.refetch()).isSuccess) requireInspection(false);
                }}
              >
                {interfaceCopy('重新核验')}
              </Button>
            </div>
          </>
        )}
        {preview && !approved && (
          <p className="device-authorization-note">
            <ShieldCheck size={16} />
            {interfaceCopy('只授权你正在使用的设备。')}
          </p>
        )}
      </section>
    </main>
  );
}

export default withHostFeature(DeviceAuthorizationPage, 'enterpriseDeviceApproval');
