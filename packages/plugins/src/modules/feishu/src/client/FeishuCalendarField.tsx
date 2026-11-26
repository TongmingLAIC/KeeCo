import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Select } from '@keeco/components/basic';
import { feishuResourcesApi } from '@keeco/plugins/feishu/client/resourceApi';
import { useFeishuResourceClient } from '@keeco/plugins/feishu/client/useFeishuResourceClient';
import { ApiError } from '@keeco/shared/api/errors';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ExternalAuthorization } from './ExternalAuthorization';

const copy = (value: string) => interfaceCopy(value);

/** Lists resources from the effective installation only; editing the selection
 * remains a draft until the existing immutable configuration plan is committed. */
export function FeishuCalendarField(props: {
  installationId: string;
  value: string;
  label: string;
  disabled: boolean;
  credentialChanged: boolean;
  onChange(value: string): void;
}) {
  const api = useFeishuResourceClient();
  const [calendars, setCalendars] = useState<Awaited<
    ReturnType<typeof feishuResourcesApi.feishuCalendars>
  > | null>(null);
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const load = useMutation({
    mutationFn: async () => {
      const saved = generation.current;
      const result = await api.feishuCalendars(props.installationId);
      if (generation.current === saved) setCalendars(result);
    }
  });
  const [authorization, setAuthorization] = useState<Awaited<
    ReturnType<typeof feishuResourcesApi.feishuAuthorization>
  > | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setAuthorization(null);
    setCalendars(null);
    setPermissionMessage(null);
    load.reset();
    return () => {
      generation.current++;
    };
  }, [props.installationId, props.credentialChanged, props.disabled]);
  const authorize = useMutation({
    mutationFn: async () => {
      const saved = generation.current;
      const requirement = await api.feishuAuthorization(props.installationId);
      if (generation.current !== saved) return;
      if (
        requirement.status === 'active' &&
        requirement.missingScopes.length === 0 &&
        (!requirement.expiresAt || Date.parse(requirement.expiresAt) > Date.now())
      ) {
        setPermissionMessage('飞书授权已具备日历范围，请检查日程权限与日历访问权限。');
        return;
      }
      setPermissionMessage(null);
      setAuthorization(requirement);
    }
  });
  const selected = [
    ...new Set(
      props.value
        .split('\n')
        .map((value) => value.trim())
        .filter(Boolean)
    )
  ];
  const options =
    calendars?.calendars.map((calendar) => ({
      value: calendar.id,
      label: calendar.title || copy('未命名日历')
    })) ?? [];
  for (const id of selected) {
    if (!options.some((option) => option.value === id))
      options.push({ value: id, label: `${copy('已保存日历')} · ${id}` });
  }
  const disabled = props.disabled || props.credentialChanged || load.isPending;
  return (
    <>
      {calendars && !props.credentialChanged ? (
        <Select
          aria-label={props.label}
          mode="multiple"
          value={selected}
          options={options}
          disabled={disabled || load.isError}
          optionFilterProp="label"
          onChange={(values: string[]) => props.onChange(values.join('\n'))}
        />
      ) : (
        <StatusNotice as="p" tone={selected.length ? 'info' : 'neutral'} role="status">
          {selected.length ? copy(`已选择 ${selected.length} 个日历`) : copy('尚未选择日历')}
        </StatusNotice>
      )}
      <Button
        type="text"
        disabled={disabled}
        loading={load.isPending}
        onClick={() => load.mutate()}
      >
        {copy(calendars || load.isError ? '重新读取日历' : '选择日历')}
      </Button>
      {props.credentialChanged && (
        <StatusNotice as="p" tone="info" role="status">
          {copy('请先保存并应用授权变更，再选择日历。')}
        </StatusNotice>
      )}
      {!props.credentialChanged && load.error instanceof ApiError && load.error.status === 403 && (
        <Button
          type="default"
          disabled={disabled || authorize.isPending}
          loading={authorize.isPending}
          onClick={() => authorize.mutate()}
        >
          {copy('授权飞书日历')}
        </Button>
      )}
      {authorize.error && (
        <StatusNotice as="p" tone="warning" role="alert">
          {copy('暂时无法读取飞书授权状态，请重试。')}
        </StatusNotice>
      )}
      {permissionMessage && (
        <StatusNotice as="p" tone="info" role="status">
          {copy(permissionMessage)}
        </StatusNotice>
      )}
      {authorization && !props.disabled && !props.credentialChanged && (
        <ExternalAuthorization
          authMethod={authorization.authMethod}
          requestedScopes={authorization.requestedScopes}
          appId={authorization.providerAppId}
          connectionId={authorization.connectionId}
          onClose={() => setAuthorization(null)}
          onAuthorized={(connection) => {
            if (
              connection.connectionId !== authorization.connectionId ||
              connection.appId !== authorization.providerAppId
            )
              return;
            setAuthorization(null);
            load.mutate();
          }}
        />
      )}
      {load.error && (
        <StatusNotice
          as="p"
          tone={load.error instanceof ApiError && load.error.status === 403 ? 'warning' : 'error'}
          role="alert"
        >
          {copy(
            load.error instanceof ApiError && load.error.status === 403
              ? '日历读取未获授权，请检查日程权限与飞书授权后重试。'
              : '日历读取失败，请重试。已保存的选择仍然保留。'
          )}
        </StatusNotice>
      )}
    </>
  );
}

export { FeishuCalendarField as AppStoreFeishuCalendarField };
