import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { usePluginResourceClient } from '@keeco/shared/api/pluginResourceContext';
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Modal, Select } from '@keeco/components/basic';
import { pluginResourcesApi } from '@keeco/shared/api/pluginResources';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { ConnectionIndexView } from '@keeco/contracts';

import { GenericConnectionDialog } from './GenericConnectionDialog';

import type {
  CredentialAuthorizationProps,
  CredentialAuthorizationPresentation
} from '@keeco/shared/pluginUI/resourceInstallation';
export type { CredentialAuthorizationPresentation } from '@keeco/shared/pluginUI/resourceInstallation';
function StandardCredentialAuthorization({
  providerId,
  onAuthorized,
  ...props
}: CredentialAuthorizationProps) {
  return (
    <Modal open title={copy('连接应用')} footer={null} onCancel={props.onClose}>
      <GenericConnectionDialog
        open
        contentOnly
        providerId={providerId}
        requestedScopes={[]}
        onConnected={onAuthorized}
        {...props}
      />
    </Modal>
  );
}

const copy = (value: string) => interfaceCopy(value);
export const CredentialSourceAccount = createContext<string | null>(null);

export function useAppStoreCredentialPending() {
  const pending = useRef(new Set<string>());
  const [busy, setBusy] = useState(false);
  const report = useCallback((field: string, active: boolean) => {
    if (active) pending.current.add(field);
    else pending.current.delete(field);
    setBusy(pending.current.size > 0);
  }, []);
  return { busy, report, isBusy: () => pending.current.size > 0 };
}
type Props = {
  itemId: string;
  configurationKey: string;
  label: string;
  queryScope: string[];
  value: string | null;
  disabled: boolean;
  required?: boolean;
  allowRevoke?: boolean;
  authorizationProvider?: string;
  authorization?: CredentialAuthorizationPresentation | undefined;
  onChange: (value: string | null) => void;
  onBusyChange: (busy: boolean) => void;
};

export function CredentialReferenceField(props: Props) {
  return (
    <CredentialField
      key={JSON.stringify([props.queryScope, props.itemId, props.configurationKey])}
      {...props}
    />
  );
}

function CredentialField(props: Props) {
  const api = usePluginResourceClient();
  const { itemId, configurationKey, queryScope, value, disabled, label, required } = props;
  const client = useQueryClient();
  const queryKey = [...queryScope, 'credential-options', itemId, configurationKey, value];
  const state = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.credentialOptions(itemId, configurationKey, value ?? undefined, signal),
    enabled: !disabled,
    retry: false
  });
  const current = useRef(props);
  current.current = props;
  const live = useRef(true),
    running = useRef(false),
    generation = useRef(0);
  const [authorizing, setAuthorizing] = useState(false);
  const authorizationGeneration = useRef<number | null>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [authorizationError, setAuthorizationError] = useState<string | null>(null);
  const [completedAuthorization, setCompletedAuthorization] = useState<{
    connection: ConnectionIndexView;
    generation: number;
  } | null>(null);
  useLayoutEffect(() => {
    generation.current++;
  }, [disabled, value]);
  useEffect(() => {
    live.current = true;
    current.current.onBusyChange(running.current);
    return () => {
      live.current = false;
      generation.current++;
      current.current.onBusyChange(false);
    };
  }, []);
  const valid = (saved: number) =>
    live.current && !current.current.disabled && generation.current === saved;
  const boundAccount = useContext(CredentialSourceAccount);
  const optionAvailable = (id: string) => {
    const fresh =
      client.getQueryState<Awaited<ReturnType<typeof pluginResourcesApi.credentialOptions>>>(
        queryKey
      );
    return (
      (!boundAccount || boundAccount === id) &&
      fresh?.status === 'success' &&
      fresh.fetchStatus === 'idle' &&
      fresh.data?.configurationKey === configurationKey &&
      fresh.data.options.some((option) => option.externalAuthorizationId === id && option.available)
    );
  };
  const command = useMutation({
    mutationFn: async (input: { kind: 'issue' | 'revoke'; id: string; generation: number }) => {
      try {
        if (!valid(input.generation)) throw new Error(copy('应用状态已变化，请重新读取授权。'));
        if (input.kind === 'issue') {
          if (!optionAvailable(input.id)) throw new Error(copy('该授权暂不可用，请重新读取。'));
          const result = await api.issueCredentialReference(itemId, configurationKey, input.id);
          if (valid(input.generation)) {
            if (!optionAvailable(input.id)) throw new Error(copy('授权状态已变化，请重新读取。'));
            current.current.onChange(result.secretRef);
          }
        } else {
          if (input.id !== current.current.value)
            throw new Error(copy('凭据引用已变化，请重新确认。'));
          const result = await api.revokeCredentialReference(input.id);
          if (result.revoked !== true) throw new Error(copy('暂未确认撤销结果，请重试。'));
          if (valid(input.generation)) {
            current.current.onChange(null);
            setConfirmation(null);
          }
          void client.invalidateQueries({
            queryKey: [...queryScope, 'credential-options', itemId, configurationKey]
          });
        }
      } finally {
        running.current = false;
        if (live.current) current.current.onBusyChange(false);
      }
    }
  });
  const launch = (kind: 'issue' | 'revoke', id: string) => {
    if (running.current || disabled) return;
    running.current = true;
    current.current.onBusyChange(true);
    command.mutate({ kind, id, generation: generation.current });
  };
  const adoptAuthorization = async (connection: ConnectionIndexView, saved: number) => {
    if (!valid(saved)) return;
    setAuthorizationError(null);
    const refreshed = await state.refetch();
    if (!valid(saved)) return;
    if (refreshed.error || !optionAvailable(connection.connectionId)) {
      setCompletedAuthorization({ connection, generation: saved });
      setAuthorizationError(copy('授权已完成，账号状态尚未确认，请重试读取。'));
      return;
    }
    setCompletedAuthorization(null);
    launch('issue', connection.connectionId);
  };
  const selected = state.data?.selected?.secretRef === value ? state.data.selected : null;
  const entries = [...(state.data?.options ?? [])];
  if (
    selected &&
    !entries.some((entry) => entry.externalAuthorizationId === selected.externalAuthorizationId)
  )
    entries.push(selected);
  const unavailable =
    disabled || state.isPending || state.isFetching || !!state.error || command.isPending;
  const provider = props.authorizationProvider ?? state.data?.authorizationProvider;
  const canAuthorize = !boundAccount && !!provider;
  const Authorization = props.authorization?.Dialog ?? StandardCredentialAuthorization;
  return (
    <>
      {!canAuthorize && !!state.data && (
        <Select
          aria-label={label}
          value={selected?.externalAuthorizationId}
          placeholder={copy(value && !selected ? '读取已选授权' : '选择已有授权')}
          disabled={unavailable}
          loading={state.isFetching || command.isPending}
          allowClear={!required && !!value}
          options={entries
            .filter((entry) => !boundAccount || entry.externalAuthorizationId === boundAccount)
            .map((entry) => ({
              value: entry.externalAuthorizationId,
              label: entry.label || copy('未命名授权'),
              disabled: !entry.available
            }))}
          onChange={(id?: string) => {
            if (!id && !required && !unavailable && !running.current) props.onChange(null);
          }}
          onSelect={(id?: string) => {
            if (!id || unavailable || running.current) return;
            if (selected?.available && selected.externalAuthorizationId === id) return;
            launch('issue', id);
          }}
        />
      )}
      {canAuthorize && selected && (
        <StatusNotice as="p" tone="info" role="status">
          {selected.label || copy(props.authorization?.selectedLabel ?? '已授权账号')}
        </StatusNotice>
      )}
      {state.isPending && (
        <StatusNotice as="p" tone="info" role="status">
          {copy('读取授权状态')}
        </StatusNotice>
      )}
      {selected && !selected.available && (
        <StatusNotice as="p" tone="warning" role="status">
          {copy(
            canAuthorize
              ? (props.authorization?.unavailableLabel ?? '授权已失效，请重新授权。')
              : '已选授权不可用，请重新选择。'
          )}
        </StatusNotice>
      )}
      {!canAuthorize &&
        !state.isPending &&
        !state.error &&
        !entries.some(
          (entry) =>
            entry.available && (!boundAccount || entry.externalAuthorizationId === boundAccount)
        ) && (
          <StatusNotice as="p" tone="neutral" role="status">
            {copy('暂无可用的外部授权。')}
          </StatusNotice>
        )}
      {state.error && (
        <StatusNotice as="p" tone="error" role="alert">
          {state.error.message}
        </StatusNotice>
      )}
      {command.error && !confirmation && (
        <StatusNotice as="p" tone="error" role="alert">
          {command.error.message}
        </StatusNotice>
      )}
      {authorizationError && (
        <StatusNotice as="p" tone="error" role="alert">
          {authorizationError}
        </StatusNotice>
      )}
      {authorizing && (
        <Authorization
          providerId={provider!}
          authMethod={state.data?.authorizationMethod}
          onClose={() => {
            authorizationGeneration.current = null;
            setAuthorizing(false);
          }}
          onAuthorized={async (connection) => {
            const saved = authorizationGeneration.current;
            authorizationGeneration.current = null;
            setAuthorizing(false);
            if (saved === null || !valid(saved)) return;
            await adoptAuthorization(connection, saved);
          }}
        />
      )}
      <div className="plugin-resource-install-buttons">
        {canAuthorize && (
          <Button
            type={selected ? 'text' : 'default'}
            disabled={unavailable}
            onClick={() => {
              setAuthorizationError(null);
              setCompletedAuthorization(null);
              authorizationGeneration.current = generation.current;
              setAuthorizing(true);
            }}
          >
            {copy(
              selected?.available
                ? (props.authorization?.replaceLabel ?? '更换账号')
                : (props.authorization?.connectLabel ?? '授权应用')
            )}
          </Button>
        )}
        {(!canAuthorize || state.error || authorizationError) && (
          <Button
            type="text"
            disabled={disabled || state.isFetching || command.isPending}
            onClick={() => {
              if (completedAuthorization && valid(completedAuthorization.generation))
                void adoptAuthorization(
                  completedAuthorization.connection,
                  completedAuthorization.generation
                );
              else void state.refetch();
            }}
          >
            {copy('重新读取授权')}
          </Button>
        )}
        {canAuthorize && command.error && command.variables?.kind === 'issue' && (
          <Button
            type="text"
            disabled={unavailable}
            onClick={() => {
              if (command.variables?.kind === 'issue' && valid(command.variables.generation))
                launch('issue', command.variables.id);
            }}
          >
            {copy('重试绑定')}
          </Button>
        )}
        {!canAuthorize && value && props.allowRevoke !== false && (
          <Button
            type="text"
            danger
            disabled={disabled || command.isPending}
            onClick={() => {
              command.reset();
              setConfirmation(value);
            }}
          >
            {copy('撤销凭据引用')}
          </Button>
        )}
      </div>
      <Modal
        title={copy('撤销凭据引用')}
        overlaySize="compact"
        open={!!confirmation}
        okText={copy('确认撤销')}
        cancelText={copy('取消')}
        okButtonProps={{
          danger: true,
          disabled: disabled || confirmation !== value,
          loading: command.isPending
        }}
        cancelButtonProps={{ disabled: command.isPending }}
        onCancel={() => {
          if (!command.isPending) {
            setConfirmation(null);
            command.reset();
          }
        }}
        onOk={() => {
          if (confirmation) launch('revoke', confirmation);
        }}
      >
        <StatusNotice as="p" tone="warning">
          {copy('撤销后，使用此引用的安装将无法继续使用该授权。外部授权本身保留。')}
        </StatusNotice>
        {command.error && (
          <StatusNotice as="p" tone="error" role="alert">
            {command.error.message}
          </StatusNotice>
        )}
      </Modal>
    </>
  );
}

export { CredentialReferenceField as AppStoreCredentialReferenceField };
