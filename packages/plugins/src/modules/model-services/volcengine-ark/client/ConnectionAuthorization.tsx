import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Select } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { arkConnectionPresets, type ArkConnectionPreset } from '../contracts';
import { arkModelConnectionApi } from './api';
import type { ModelServiceAuthorizationProps } from '@keeco/shared/modelServiceConnectionUi';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

export function ArkConnectionControl({
  presetId,
  providerKey,
  disabled,
  onImported
}: ModelServiceAuthorizationProps) {
  const preset = arkConnectionPresets.find((id) => id === presetId);
  const canAuthorize = Boolean(preset) && hostCapability('hostProcesses');
  const availability = useQuery({
    queryKey: ['ark-model-connection', 'availability'],
    queryFn: arkModelConnectionApi.available,
    enabled: canAuthorize,
    retry: false
  });
  const [id, setId] = useState<string>();
  const [profile, selectProfile] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const mounted = useRef(true);
  const current = useRef<string | undefined>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (current.current) void arkModelConnectionApi.cancel(current.current).catch(() => {});
    };
  }, []);
  const authorization = useQuery({
    queryKey: ['ark-model-connection', id],
    queryFn: async () => (await arkModelConnectionApi.view(id!)).data,
    enabled: Boolean(id),
    retry: false,
    refetchInterval: ({ state }) =>
      state.status !== 'error' && (!state.data || state.data.status === 'authorizing')
        ? 1_000
        : false
  });
  const state = authorization.data;
  if (!preset || !canAuthorize || !availability.data?.data.available) return null;

  async function start(preset: ArkConnectionPreset) {
    setFailure('');
    setBusy(true);
    try {
      const { data } = await arkModelConnectionApi.start(preset);
      if (!mounted.current) {
        void arkModelConnectionApi.cancel(data.id).catch(() => {});
        return;
      }
      current.current = data.id;
      setId(data.id);
      selectProfile(undefined);
    } catch {
      if (mounted.current) setFailure('无法启动方舟登录，请稍后重试。');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function cancel() {
    if (!id) return;
    setBusy(true);
    try {
      await arkModelConnectionApi.cancel(id);
    } catch {
      // An expired attempt needs no further cancellation.
    } finally {
      current.current = undefined;
      if (mounted.current) {
        setId(undefined);
        setBusy(false);
      }
    }
  }

  async function importProfile() {
    if (!id || !profile) return;
    setFailure('');
    setBusy(true);
    try {
      const { data } = await arkModelConnectionApi.importProfile(id, profile, providerKey);
      current.current = undefined;
      if (mounted.current) onImported(data);
    } catch {
      if (mounted.current) setFailure('无法导入所选方舟配置。可重新授权，或粘贴 API Key。');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const error =
    failure ||
    (authorization.isError
      ? '授权状态已失效，请重新登录。'
      : state?.status === 'failed'
        ? {
            'cli-missing': '当前桌面宿主未找到 ArkCLI。安装官方 ArkCLI 后重试，或粘贴 API Key。',
            'login-failed': '方舟登录未完成，请重试或粘贴 API Key。',
            'no-profiles': '此账号没有当前方舟产品的北京区域配置，请检查订阅或粘贴 API Key。'
          }[state.reason]
        : '');
  const waiting = id && !authorization.isError && (!state || state.status === 'authorizing');
  return (
    <section className="provider-model-list-section" aria-label={interfaceCopy('方舟授权')}>
      {state?.status === 'ready' && !authorization.isError ? (
        <div className="model-setup-model-row">
          <Select
            className="model-setup-model-select"
            aria-label={interfaceCopy('方舟配置')}
            placeholder={interfaceCopy('选择要导入的方舟配置')}
            value={profile}
            disabled={busy || disabled}
            onChange={selectProfile}
            options={state.profiles.map(({ name, project }) => ({
              value: name,
              label: project ? `${name} · ${project}` : name
            }))}
          />
          <Button
            htmlType="button"
            disabled={!profile || disabled}
            loading={busy}
            onClick={() => void importProfile()}
          >
            {interfaceCopy('导入连接')}
          </Button>
          <Button htmlType="button" type="text" disabled={busy} onClick={() => void cancel()}>
            {interfaceCopy('取消')}
          </Button>
        </div>
      ) : waiting ? (
        <div className="model-setup-model-row">
          <StatusNotice as="p" role="status" tone="info">
            {interfaceCopy('请在浏览器完成方舟登录。')}
          </StatusNotice>
          <Button htmlType="button" type="text" disabled={busy} onClick={() => void cancel()}>
            {interfaceCopy('取消')}
          </Button>
        </div>
      ) : (
        <Button
          htmlType="button"
          disabled={disabled}
          loading={busy}
          onClick={() => void start(preset)}
        >
          {interfaceCopy('在浏览器登录方舟')}
        </Button>
      )}
      {error && (
        <StatusNotice as="p" role="alert" tone="error">
          {interfaceCopy(error)}
        </StatusNotice>
      )}
    </section>
  );
}
