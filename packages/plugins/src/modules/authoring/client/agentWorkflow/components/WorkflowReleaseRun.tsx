import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

import { useTranslation } from 'react-i18next';
import { PrimaryActionButton } from '@keeco/components/basic';
import { Alert, Button, Input, InputNumber, Select, Space } from '@keeco/components/basic';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  createClientCorrelationToken,
  type PlatformJsonValue,
  type TriggerWorkflowExecutionRequest
} from '@keeco/shared/api';
import type { WorkflowExecutions } from '@keeco/shared/pluginUI/executionServices';
import { optionalWorkspaceService } from '@keeco/shared/pluginUI/workspaceServices';
import { workflowAuthoring } from '@keeco/shared/pluginUI/workflowAuthoring';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { type WorkflowInstallation } from '@keeco/shared/api/types/workflowInstallations';
import { type WorkflowProductionRelease } from '@keeco/shared/api/types/workflow';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { optionalSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { SessionExecutions, type ExecutionHooks } from '@keeco/shared/pluginUI/sessionExecutions';
import { useCurrentUser } from '@keeco/shared/auth';
import type { ValueSchema, WorkflowSpec } from '@keeco/contracts/graph-definition';

const runtimeExecutionsApi = optionalWorkspaceService<WorkflowExecutions>('workflow.executions');

interface RunIntent {
  request: TriggerWorkflowExecutionRequest;
  executionId?: string;
  runtimeRevisionId?: string;
}

const terminal = new Set(['succeeded', 'failed', 'cancelled', 'dead_letter']);
const fieldLabel = (name: string) =>
  ['question', 'prompt', 'message', 'query', 'text', 'input'].includes(name) ? '本次请求' : name;

/** Start an immutable published version, then hand off to its real Session.
 * A lost response reuses the same persisted delivery key and exact payload. */
type RunProps = (
  | { release: WorkflowProductionRelease; installation?: never }
  | {
      installation: WorkflowInstallation;
      release?: never;
    }
) & { onSessionOpened?: (() => void) | undefined; onDismiss?: () => void };

export function WorkflowReleaseRun(props: RunProps) {
  const viewer = useCurrentUser();
  if (!viewer) return <ContentState busy title={interfaceCopy('读取中')} />;
  const subjectId = authSubjectId(viewer);
  if (!subjectId)
    return <Alert type="error" title={interfaceCopy('无法读取当前身份，请刷新后重试。')} />;
  const key = props.installation ? `installed:${props.installation.id}` : props.release.id;
  return (
    <WorkflowReleaseRunForViewer key={`${subjectId}:${key}`} {...props} viewerId={subjectId} />
  );
}

type WorkflowReleaseRunForViewerViewProps = RunProps & { viewerId: string };
const WorkflowReleaseRunForViewer = optionalSurface<
  { hooks: ExecutionHooks; api: WorkflowExecutions },
  WorkflowReleaseRunForViewerViewProps
>(
  SessionExecutions && runtimeExecutionsApi
    ? { hooks: SessionExecutions, api: runtimeExecutionsApi }
    : undefined,
  WorkflowReleaseRunForViewerView
);

function WorkflowReleaseRunForViewerView({
  provided: { hooks: SessionExecutions, api: runtimeExecutionsApi },
  release,
  installation,
  viewerId,
  onDismiss,
  onSessionOpened
}: WorkflowReleaseRunForViewerViewProps & {
  provided: { hooks: ExecutionHooks; api: WorkflowExecutions };
}) {
  useInterfaceLanguage();
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  if (!workflowAuthoring) return <UnavailableSurface />;
  const { workflowApi, workflowInstallationApi } = workflowAuthoring;
  const runtimeRevisionId = installation?.runtimeRevisionId ?? release?.runtimeRevisionId;
  const storageKey = installation
    ? `workflow-installed-run:${viewerId}:${installation.id}`
    : `workflow-release-run:${viewerId}:${release!.workflowId}:${release!.id}`;
  const draftKey = `${storageKey}:draft:${runtimeRevisionId}:${installation?.version ?? ''}`;
  const [draft, setDraft] = useState<{
    values: Record<string, string | number | boolean | undefined>;
    triggerId?: string;
  }>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
      if (
        saved?.values &&
        typeof saved.values === 'object' &&
        !Array.isArray(saved.values) &&
        Object.values(saved.values).every((value) =>
          ['string', 'number', 'boolean'].includes(typeof value)
        )
      )
        return {
          values: saved.values,
          ...(typeof saved.triggerId === 'string' ? { triggerId: saved.triggerId } : {})
        };
      return { values: {} };
    } catch {
      return { values: {} };
    }
  });
  const values = draft.values;
  const triggerId = draft.triggerId;
  function saveDraft(next: typeof draft) {
    setDraft(next);
    try {
      sessionStorage.setItem(draftKey, JSON.stringify(next));
    } catch {
      setError('输入暂未保存，关闭页面前请保留本次请求。');
    }
  }
  const [spec, setSpec] = useState<WorkflowSpec>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [intent, setIntent] = useState<RunIntent | undefined>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as RunIntent | null;
      if (
        saved &&
        (installation
          ? saved.request.installationId === installation.id && !!saved.runtimeRevisionId
          : saved.request.runtimeRevisionId === runtimeRevisionId)
      )
        return saved;
    } catch {
      /* An unavailable local draft is not an execution fact. */
    }
    return undefined;
  });
  const sending = useRef(false);
  const active = useRef(true);
  const openedSession = useRef<string | undefined>(undefined);
  const hasIntent = !!intent;
  useEffect(() => {
    active.current = true;
    let current = true;
    // Recovery reads the accepted task, even if the installation was removed.
    if (hasIntent) {
      setLoading(false);
      return () => {
        active.current = false;
      };
    }
    const read = installation
      ? workflowInstallationApi.runContract(installation).then((contract) => contract.spec)
      : workflowApi
          .getProductionRevision(release!.workflowId, release!.revisionId)
          .then((revision) => {
            if (
              revision.id !== release!.revisionId ||
              revision.workflowId !== release!.workflowId ||
              revision.digest !== release!.revisionDigest
            )
              throw new Error('发布内容不一致');
            return revision.canonicalSpec;
          });
    void read
      .then((definition) => {
        if (current) setSpec(definition);
      })
      .catch(() => {
        if (current) setError('无法读取此版本，请关闭后重试。');
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      active.current = false;
    };
  }, [installation, release, hasIntent]);

  const execution = SessionExecutions.useRuntimeExecution(intent?.executionId, {
    refetchInterval: (query) =>
      query.state.data?.sessionId || terminal.has(query.state.data?.status ?? '') ? false : 1000
  });
  const sessionId = execution.data?.sessionId;
  const submittedDraftKey = intent
    ? `${storageKey}:draft:${intent.runtimeRevisionId ?? intent.request.runtimeRevisionId}:${intent.request.installationVersion ?? ''}`
    : draftKey;
  useEffect(() => {
    if (!sessionId || openedSession.current === sessionId) return;
    openedSession.current = sessionId;
    try {
      sessionStorage.removeItem(storageKey);
      sessionStorage.removeItem(submittedDraftKey);
    } catch {
      /* Keep the accepted execution for recovery. */
    }
    // Close the source window's portal before navigating. Otherwise clicking
    // its retained dialog can reactivate the workflow over the new Session.
    onSessionOpened?.();
    navigate(`/session/${encodeURIComponent(sessionId)}`);
  }, [navigate, sessionId, storageKey, submittedDraftKey, onSessionOpened]);

  const triggers = spec?.triggerContract.triggers.filter((entry) => entry.kind === 'manual') ?? [];
  const trigger = intent
    ? triggers.find((entry) => entry.id === intent.request.triggerId)
    : (triggers.find((entry) => entry.id === triggerId) ?? triggers[0]);
  const schemaName = spec?.interface.inputSchemaRef?.match(/^#\/schemas\/([^/]+)$/)?.[1];
  const schema = spec?.graph.schemas.find((entry) => entry.name === schemaName)?.schema;
  const fields =
    schema?.type === 'object'
      ? schema.properties.map((property) => ({
          ...property,
          required: schema.required.includes(property.name)
        }))
      : schema
        ? [{ name: 'input', schema, required: true }]
        : [];

  function persist(next: RunIntent) {
    // Refuse to send if we cannot retain the key needed for a safe retry.
    sessionStorage.setItem(storageKey, JSON.stringify(next));
    setIntent(next);
  }

  async function start() {
    if (
      sending.current ||
      (!intent && (!runtimeRevisionId || !trigger || !schema || release?.revoked))
    )
      return;
    sending.current = true;
    setBusy(true);
    setError(undefined);
    let persisted = intent;
    try {
      let next = intent;
      if (next) {
        const recovered = await runtimeExecutionsApi.findDelivery(
          next.runtimeRevisionId ?? next.request.runtimeRevisionId!,
          next.request.deliveryKey
        );
        if (recovered.execution) {
          persist({ ...next, executionId: recovered.execution.id });
          return;
        }
      }
      if (!next && schema && trigger && runtimeRevisionId) {
        const parsed: Record<string, PlatformJsonValue> = {};
        for (const field of fields) {
          const value = values[field.name];
          if (value === undefined || value === '') {
            if (field.required && field.schema.type !== 'null')
              throw new Error(
                `请填写${localizedAssetField(field.schema.presentation, 'label', i18n.language) || fieldLabel(field.name)}。`
              );
            if (field.required) parsed[field.name] = null;
            continue;
          }
          parsed[field.name] =
            field.schema.type === 'object' || field.schema.type === 'array'
              ? (JSON.parse(String(value)) as PlatformJsonValue)
              : value;
        }
        next = {
          runtimeRevisionId,
          request: {
            ...(installation
              ? { installationId: installation.id, installationVersion: installation.version }
              : { runtimeRevisionId }),
            triggerId: trigger.id,
            kind: 'manual',
            deliveryKey: `workflow-release:${createClientCorrelationToken()}`,
            payload: schema.type === 'object' ? parsed : parsed.input!
          }
        };
        persist(next);
        persisted = next;
      }
      if (!next) return;
      const result = await runtimeExecutionsApi.trigger(next.request);
      const accepted = { ...next, executionId: result.id };
      sessionStorage.setItem(storageKey, JSON.stringify(accepted));
      if (active.current) setIntent(accepted);
    } catch (cause) {
      // Only the first, explicitly rejected admission can unlock editing.
      // A retry may follow an accepted request whose response was lost.
      const code = cause instanceof ApiError ? apiProblemCode(cause) : undefined;
      if (
        !intent &&
        persisted &&
        code &&
        [
          'invalid_request',
          'workflow_input_invalid',
          'workflow_installation_conflict',
          'workflow_installation_removed',
          'workflow_installation_not_found',
          'workflow_installation_not_authorized',
          'agent_release_revoked',
          'workflow_release_not_found',
          'workflow_runtime_revision_not_found',
          'agent_binding_drift',
          'workflow_not_found',
          'resource_denied',
          'forbidden',
          'model_dependency_unavailable',
          'agent_graph_unsupported',
          'workflow_node_kind_unsupported'
        ].includes(code)
      ) {
        try {
          sessionStorage.removeItem(storageKey);
          setIntent(undefined);
          setError(
            code === 'workflow_input_invalid'
              ? '输入不符合此版本要求，请修改后重试。'
              : '本次启动未获准，请刷新安装状态并检查版本或权限后重试。'
          );
          return;
        } catch {
          /* Retain the intent if storage cannot confirm its removal. */
        }
      }
      if (active.current)
        setError(
          persisted
            ? '启动结果尚未确认。重试会核对同一次请求，不会重复启动。'
            : cause instanceof SyntaxError
              ? '结构化内容格式不正确，请检查后重试。'
              : cause instanceof Error && /^请填写/.test(cause.message)
                ? cause.message
                : '暂时无法保存本次请求，请检查浏览器存储后重试。'
        );
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }

  if (loading && !intent) return <ContentState busy title={interfaceCopy('读取中')} />;
  return (
    <section aria-label={interfaceCopy('运行已发布工作流')}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {!intent && !trigger ? (
        <p>{interfaceCopy('此版本未配置手动启动入口。')}</p>
      ) : !intent && !schema ? (
        <StatusNotice as="p" tone="warning">
          {interfaceCopy('无法读取此版本的输入要求。')}
        </StatusNotice>
      ) : (
        <Space orientation="vertical" style={{ width: '100%' }}>
          {triggers.length > 1 ? (
            <Select
              aria-label={interfaceCopy('启动入口')}
              value={trigger?.id}
              disabled={!!intent}
              onChange={(id) => {
                saveDraft({ triggerId: id, values: {} });
              }}
              options={triggers.map((entry, index) => ({
                value: entry.id,
                label: interfaceCopy('入口 {{v0}}', { v0: index + 1 })
              }))}
            />
          ) : null}
          {intent ? (
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              {typeof intent.request.payload === 'string'
                ? intent.request.payload
                : JSON.stringify(intent.request.payload, null, 2)}
            </pre>
          ) : null}
          {(intent ? [] : fields).map((field) => (
            <label
              key={field.name}
              className={onDismiss ? 'workflow-enterprise-run-field' : undefined}
              style={onDismiss ? undefined : { display: 'block' }}
            >
              <span>
                {localizedAssetField(field.schema.presentation, 'label', i18n.language) ||
                  fieldLabel(field.name)}
                {field.required ? interfaceCopy('（必填）') : ''}
                {field.schema.presentation?.help ? (
                  <p>{localizedAssetField(field.schema.presentation, 'help', i18n.language)}</p>
                ) : null}
              </span>
              <WorkflowInput
                schema={field.schema}
                minRows={onDismiss ? 3 : 2}
                label={
                  localizedAssetField(field.schema.presentation, 'label', i18n.language) ||
                  fieldLabel(field.name)
                }
                value={values[field.name]}
                disabled={!!intent || busy}
                onChange={(value) =>
                  saveDraft({ ...draft, values: { ...values, [field.name]: value } })
                }
              />
            </label>
          ))}
          {intent?.executionId ? (
            <>
              <StatusNotice
                as="p"
                tone={
                  terminal.has(execution.data?.status ?? '')
                    ? execution.data?.status === 'succeeded'
                      ? 'neutral'
                      : 'info'
                    : execution.isError
                      ? 'error'
                      : 'loading'
                }
                role="status"
              >
                {terminal.has(execution.data?.status ?? '')
                  ? execution.data?.status === 'succeeded'
                    ? interfaceCopy('运行已结束，尚未读取到对应会话。')
                    : interfaceCopy('这次运行未能完成，请检查输入与工作流配置。')
                  : execution.isError
                    ? interfaceCopy('运行状态读取失败，请重试。')
                    : interfaceCopy('正在打开会话…')}
              </StatusNotice>
              {execution.data && !terminal.has(execution.data.status) && (
                <Button
                  disabled={busy || execution.data.status === 'cancelling'}
                  onClick={async () => {
                    if (sending.current) return;
                    sending.current = true;
                    setBusy(true);
                    try {
                      await runtimeExecutionsApi.cancel(
                        intent.executionId!,
                        execution.data!.version
                      );
                      await execution.refetch();
                    } catch {
                      setError('取消结果未确认，请重新读取运行状态。');
                    } finally {
                      sending.current = false;
                      setBusy(false);
                    }
                  }}
                >
                  {interfaceCopy(execution.data.status === 'cancelling' ? '正在取消' : '取消任务')}
                </Button>
              )}
              {execution.isError || terminal.has(execution.data?.status ?? '') ? (
                <Button onClick={() => void execution.refetch()}>
                  {interfaceCopy('重新读取运行状态')}
                </Button>
              ) : null}
              {terminal.has(execution.data?.status ?? '') ? (
                <Button
                  onClick={() => {
                    try {
                      sessionStorage.removeItem(storageKey);
                    } catch {
                      setError('无法清理上次启动记录，请检查浏览器存储后重试。');
                      return;
                    }
                    setIntent(undefined);
                    setError(undefined);
                  }}
                >
                  {interfaceCopy('填写新的请求')}
                </Button>
              ) : null}
            </>
          ) : (
            <div className={onDismiss ? 'workflow-enterprise-run-actions' : undefined}>
              {onDismiss && (
                <Button disabled={busy} onClick={onDismiss}>
                  {interfaceCopy('取消')}
                </Button>
              )}
              <PrimaryActionButton loading={busy} onClick={() => void start()}>
                {intent
                  ? interfaceCopy('重试本次启动')
                  : onDismiss
                    ? interfaceCopy('开始运行')
                    : interfaceCopy('在会话中运行')}
              </PrimaryActionButton>
            </div>
          )}
        </Space>
      )}
    </section>
  );
}

function WorkflowInput({
  schema,
  minRows,
  label,
  value,
  disabled,
  onChange
}: {
  schema: ValueSchema;
  minRows: number;
  label: string;
  value: string | number | boolean | undefined;
  disabled: boolean;
  onChange: (value: string | number | boolean | undefined) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { i18n } = useTranslation();
  const placeholder = localizedAssetField(schema.presentation, 'placeholder', i18n.language);
  if (schema.presentation?.options?.length)
    return (
      <Select
        aria-label={label}
        placeholder={placeholder}
        disabled={disabled}
        value={value == null ? undefined : JSON.stringify(value)}
        onChange={(key) =>
          onChange(
            schema.presentation?.options?.find((entry) => JSON.stringify(entry.value) === key)
              ?.value ?? undefined
          )
        }
        options={schema.presentation.options.map((entry) => ({
          value: JSON.stringify(entry.value),
          label: localizedAssetField(entry, 'label', i18n.language)
        }))}
      />
    );
  if (schema.type === 'boolean')
    return (
      <Select
        aria-label={label}
        value={value === undefined ? undefined : String(value)}
        disabled={disabled}
        onChange={(next) => onChange(next === 'true')}
        options={[
          { value: 'true', label: interfaceCopy('是') },
          { value: 'false', label: interfaceCopy('否') }
        ]}
      />
    );
  if (schema.type === 'integer' || schema.type === 'number')
    return (
      <InputNumber
        aria-label={label}
        value={typeof value === 'number' ? value : undefined}
        disabled={disabled}
        precision={schema.type === 'integer' ? 0 : undefined}
        onChange={(next) => onChange(next ?? undefined)}
      />
    );
  if (schema.type === 'null') return <span>{interfaceCopy('无')}</span>;
  return (
    <Input.TextArea
      aria-label={label}
      value={String(value ?? '')}
      disabled={disabled}
      autoSize={{ minRows, maxRows: 8 }}
      placeholder={
        placeholder ||
        (schema.type === 'object' || schema.type === 'array'
          ? interfaceCopy('输入 JSON 内容')
          : undefined)
      }
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
