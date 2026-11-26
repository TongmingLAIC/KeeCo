import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { updateInstallationDraft } from '@keeco/shared/pluginUI/resourceInstallation';
import { usePluginResourceClient } from '@keeco/shared/api/pluginResourceContext';
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Button,
  ContentState,
  Form,
  FormActions,
  FormSection,
  Input,
  InputNumber,
  Select,
  Switch,
  TextArea
} from '@keeco/components/basic';
import { appStoreSettingsSchema, type AppStorePlan, type AppStoreSettings } from '@keeco/contracts';
import { type PluginResourceInstallationDetail } from '@keeco/shared/api/pluginResources';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientCorrelationToken } from '@keeco/shared/api/idempotency';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

import { ResourcePlanChanges } from './ResourcePlanChanges';
import { resourceInstallationView } from './resourceInstallationView';
import {
  resourceConfigurationLabel,
  readAppStoreConfiguration
} from './ResourceConfigurationFields';
import {
  CredentialReferenceField,
  useAppStoreCredentialPending
} from '@keeco/plugins/connections/client/CredentialReferenceField';

const copy = (value: string) => interfaceCopy(value);
type Props = {
  installation: PluginResourceInstallationDetail;
  queryScope: string[];
  unavailable?: boolean;
};
type Draft = Record<string, Record<string, string | number | boolean | null>>;
const conflict = '安装状态已变化，请刷新后重新检查。';
function sameSettingsRevision(
  current: PluginResourceInstallationDetail,
  base: PluginResourceInstallationDetail
) {
  return (
    current.installation.id === base.installation.id &&
    current.installation.controlRevision === base.installation.controlRevision &&
    current.installation.effectiveRevisionId === base.installation.effectiveRevisionId &&
    current.effective?.revision.id === base.effective?.revision.id &&
    current.effective?.plan.id === base.effective?.plan.id
  );
}
function draftFrom(plan: AppStorePlan): Draft {
  return Object.fromEntries(
    plan.graph.map((node) => [
      node.itemId,
      Object.fromEntries(
        (node.manifest.configuration ?? []).map((field) => {
          const value = node.settings[field.key];
          return [
            field.key,
            Array.isArray(value)
              ? value.join('\n')
              : value && typeof value === 'object'
                ? value.secretRef
                : (value ?? null)
          ];
        })
      )
    ])
  );
}
function configurationFrom(plan: AppStorePlan, draft: Draft) {
  return plan.graph.map((node) => {
    const values: AppStoreSettings = { ...node.settings };
    for (const field of node.manifest.configuration ?? []) {
      const value = draft[node.itemId]?.[field.key];
      if (value === null || value === undefined || value === '') {
        if (field.required)
          throw new Error(`${resourceConfigurationLabel(field)}：${copy('必填项。')}`);
        delete values[field.key];
      } else if (field.kind === 'secret-reference') {
        const parsed = appStoreSettingsSchema.safeParse({ [field.key]: { secretRef: value } });
        if (!parsed.success)
          throw new Error(
            `${resourceConfigurationLabel(field)}：${copy('请选择有效的凭据引用。')}`
          );
        values[field.key] = parsed.data[field.key]!;
      } else if (field.kind === 'string-list') {
        values[field.key] = readAppStoreConfiguration([field], { [field.key]: value })[field.key]!;
      } else {
        if (typeof value !== field.kind || (typeof value === 'number' && !Number.isFinite(value)))
          throw new Error(`${field.key}：${copy('配置值格式无效。')}`);
        values[field.key] = value;
      }
    }
    return { itemId: node.itemId, values };
  });
}

/** Edits one installation through the existing immutable plan and commit authority. */
export function ResourceInstallationSettings(props: Props) {
  if (!props.installation.effective) return <ContentState title={copy('尚无生效配置')} />;
  return <InstallationSettingsForm key={props.installation.installation.id} {...props} />;
}

function InstallationSettingsForm({
  installation: detail,
  queryScope,
  unavailable = false
}: Props) {
  const api = usePluginResourceClient();
  const client = useQueryClient();
  const credentialPending = useAppStoreCredentialPending();
  const [base, setBase] = useState(detail);
  const plan = base.effective!.plan;
  const presentation = resourceInstallationView({ installation: detail });
  const [draft, setDraft] = useState(() => draftFrom(plan));
  const [policy, setPolicy] = useState(base.installation.versionPolicy);
  const [preview, setPreview] = useState<AppStorePlan | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const commitSent = useRef(false);
  const running = useRef(false);
  const stale = !sameSettingsRevision(detail, base);
  const inactive =
    detail.installation.desiredState !== 'enabled' ||
    ['pending', 'uninstalling', 'uninstalled'].includes(detail.installation.realizationState) ||
    ['pending', 'preparing'].includes(detail.operation.phase);
  const prepare = useMutation({
    mutationFn: async () => {
      if (credentialPending.isBusy()) throw new Error(copy('请等待凭据操作完成。'));
      if (running.current) throw new Error(copy('操作正在进行。'));
      running.current = true;
      try {
        if (unavailable) throw new Error(copy('安装信息暂不可读取，请刷新后重试。'));
        if (stale || inactive) throw new Error(copy(conflict));
        const configuration = configurationFrom(plan, draft);
        const current = await api.installation(base.installation.id);
        if (
          !sameSettingsRevision(current, base) ||
          current.installation.desiredState !== 'enabled' ||
          ['pending', 'preparing'].includes(current.operation.phase)
        )
          throw new Error(copy(conflict));
        const next = await api.plan(plan.itemId, plan.versionId, {
          installationId: base.installation.id,
          host: plan.host,
          versionPolicy: policy,
          configuration
        });
        if (
          next.installationId !== base.installation.id ||
          next.expectedRevision !== base.installation.controlRevision
        )
          throw new Error(copy(conflict));
        return next;
      } finally {
        running.current = false;
      }
    },
    onSuccess: (next) => {
      commit.reset();
      commitSent.current = false;
      key.current = createClientCorrelationToken();
      setPreview(next);
    }
  });
  const commit = useMutation({
    mutationFn: async () => {
      if (!preview || !key.current || running.current) throw new Error(copy('请重新检查变更。'));
      if (unavailable && !commitSent.current)
        throw new ApiError(409, copy('安装信息暂不可读取，请刷新后重试。'));
      running.current = true;
      try {
        commitSent.current = true;
        return await api.commit(preview.id, key.current);
      } finally {
        running.current = false;
      }
    },
    onSuccess: async ({ installation }) => {
      setSubmitted(
        installation.realizationState === 'pending'
          ? '已提交，正在应用。'
          : installation.realizationState === 'failed'
            ? '已提交，应用失败。请查看安装状态。'
            : '已提交，请刷新查看生效状态。'
      );
      setPreview(null);
      key.current = null;
      commitSent.current = false;
      await client.invalidateQueries({ queryKey: queryScope });
    },
    onError: (error) => {
      // A definite rejection can be replanned; an uncertain delivery must replay this key.
      if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
        key.current = null;
        commitSent.current = false;
        setPreview(null);
      }
    }
  });
  const reload = useMutation({
    mutationFn: async () => {
      const next = await api.installation(base.installation.id);
      if (!next.effective) throw new Error(copy('尚无生效配置，请稍后重新载入。'));
      return next;
    },
    onMutate: () => {
      prepare.reset();
      commit.reset();
    },
    onSuccess: (next) => {
      if (!next.effective) return;
      setBase(next);
      setDraft(draftFrom(next.effective.plan));
      setPolicy(next.installation.versionPolicy);
      setSubmitted(null);
      setPreview(null);
      key.current = null;
      commitSent.current = false;
      prepare.reset();
      commit.reset();
      client.setQueryData([...queryScope, 'installation', next.installation.id], next);
    }
  });
  const locked =
    !!preview || !!submitted || prepare.isPending || commit.isPending || reload.isPending;
  const error = prepare.error ?? commit.error ?? reload.error;
  return (
    <section className="plugin-resource-section" aria-label={copy('安装配置')}>
      <Form layout="vertical" onFinish={() => prepare.mutate()}>
        <FormSection columns={1}>
          <Form.Item label={copy('版本策略')}>
            <Select
              aria-label={copy('版本策略')}
              value={policy}
              disabled={locked || inactive}
              onChange={(value) => {
                setPolicy(value);
                prepare.reset();
              }}
              options={[
                { value: 'fixed', label: copy('固定版本') },
                { value: 'follow-installed', label: copy('跟随最新生效版本') }
              ]}
            />
          </Form.Item>
          {plan.graph.flatMap((node) =>
            (node.manifest.configuration ?? []).map((field) => {
              const value = draft[node.itemId]?.[field.key];
              const custom = node.itemId === plan.itemId ? presentation.field?.(field) : undefined;
              const Editor = custom?.Editor;
              const dependency = custom?.dependsOn;
              const label =
                node.itemId === plan.itemId
                  ? custom?.label
                    ? copy(custom.label)
                    : resourceConfigurationLabel(field)
                  : `${node.manifest.capabilities[0]?.name ?? copy('依赖')} · ${resourceConfigurationLabel(field)}`;
              const update = (next: string | number | boolean | null) => {
                setDraft((previous) => ({
                  ...previous,
                  [node.itemId]: updateInstallationDraft(
                    previous[node.itemId] ?? {},
                    field.key,
                    next,
                    node.manifest.configuration ?? [],
                    node.itemId === plan.itemId ? presentation : undefined
                  )
                }));
                prepare.reset();
              };
              return (
                <Form.Item
                  key={`${node.itemId}:${field.key}`}
                  label={label}
                  required={field.required}
                >
                  {field.kind === 'secret-reference' ? (
                    <CredentialReferenceField
                      key={`${plan.id}:${node.itemId}:${field.key}`}
                      itemId={node.itemId}
                      authorizationProvider={custom?.authorizationProvider}
                      authorization={custom?.authorization}
                      configurationKey={field.key}
                      label={label}
                      queryScope={queryScope}
                      value={typeof value === 'string' ? value : null}
                      required={field.required}
                      disabled={locked || inactive || unavailable || stale}
                      onChange={update}
                      onBusyChange={(busy) =>
                        credentialPending.report(`${node.itemId}:${field.key}`, busy)
                      }
                    />
                  ) : Editor ? (
                    <Editor
                      key={JSON.stringify([
                        plan.id,
                        dependency && draft[node.itemId]?.[dependency]
                      ])}
                      installationId={detail.installation.id}
                      label={label}
                      value={typeof value === 'string' ? value : ''}
                      disabled={locked || inactive || unavailable || stale}
                      dependencyChanged={
                        !!dependency &&
                        draft[node.itemId]?.[dependency] !==
                          draftFrom(plan)[node.itemId]?.[dependency]
                      }
                      onChange={update}
                    />
                  ) : field.kind === 'string-list' ? (
                    <TextArea
                      aria-label={label}
                      disabled={locked || inactive}
                      value={typeof value === 'string' ? value : ''}
                      placeholder={copy('每行一个，留空则不选择')}
                      onChange={(event) => update(event.target.value)}
                    />
                  ) : field.kind === 'boolean' ? (
                    <Switch
                      aria-label={label}
                      checked={value === true}
                      disabled={locked || inactive}
                      onChange={update}
                    />
                  ) : field.kind === 'number' ? (
                    <InputNumber
                      aria-label={label}
                      value={typeof value === 'number' ? value : null}
                      disabled={locked || inactive}
                      onChange={update}
                    />
                  ) : (
                    <Input
                      aria-label={label}
                      value={typeof value === 'string' ? value : ''}
                      maxLength={8000}
                      disabled={locked || inactive}
                      autoComplete="off"
                      onChange={(event) => update(event.target.value)}
                    />
                  )}
                </Form.Item>
              );
            })
          )}
        </FormSection>
        {stale && !submitted && (
          <StatusNotice as="p" tone="info" role="status">
            {copy(conflict)}
          </StatusNotice>
        )}
        {error && (
          <StatusNotice as="p" tone="error" role="alert">
            {error.message}
          </StatusNotice>
        )}
        {inactive && !submitted && (
          <StatusNotice as="p" tone="info" role="status">
            {copy('当前安装状态不允许修改配置。')}
          </StatusNotice>
        )}
        {submitted ? (
          <StatusNotice as="p" tone="info" role="status">
            {copy(submitted)}
          </StatusNotice>
        ) : preview ? (
          <>
            <ResourcePlanChanges
              before={plan}
              after={preview}
              previousPolicy={base.installation.versionPolicy}
            />
            {commit.error && key.current && (
              <StatusNotice as="p" tone="info" role="status">
                {copy('结果未确认，重试将核对同一次提交。')}
              </StatusNotice>
            )}
            <FormActions>
              <Button
                type="text"
                disabled={commit.isPending || !!commit.error}
                onClick={() => {
                  setPreview(null);
                  key.current = null;
                  commitSent.current = false;
                }}
              >
                {copy('继续编辑')}
              </Button>
              <Button
                type="primary"
                loading={commit.isPending}
                disabled={unavailable && !commitSent.current}
                onClick={() => commit.mutate()}
              >
                {copy(commit.error ? '重试提交' : '确认提交')}
              </Button>
            </FormActions>
          </>
        ) : (
          <FormActions>
            <Button
              type="primary"
              htmlType="submit"
              loading={prepare.isPending}
              disabled={credentialPending.busy || inactive || unavailable || reload.isPending}
            >
              {copy('检查变更')}
            </Button>
          </FormActions>
        )}
        {(stale || submitted || !!error) && !preview && (
          <FormActions>
            <Button type="text" loading={reload.isPending} onClick={() => reload.mutate()}>
              {copy(submitted ? '刷新生效状态' : '放弃修改并重新载入')}
            </Button>
          </FormActions>
        )}
      </Form>
    </section>
  );
}
