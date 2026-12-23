import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { localizedAssetField } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { LocalizedTextInput } from '@keeco/components/advanced/LocalizedTextInput';

import { i18n } from '@keeco/shared/i18n';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { AdaptiveFormPanel } from '@keeco/components/advanced/AdaptiveFormPanel';
import { createPortal } from 'react-dom';
import { Field, type FieldRenderProps } from '@flowgram.ai/free-layout-editor';
import type {
  EnterpriseActionConfig,
  WorkflowNativeNodeKind,
  WorkflowNodeSpec
} from '@keeco/plugins/agents/client/lifecycle';
import { Button, Input, Popconfirm, Popover, Tooltip } from '@keeco/components/basic';
import { AlertCircle, ChevronDown, ChevronRight, Copy, ShieldCheck, Trash2 } from 'lucide-react';
import {
  createContext,
  useContext,
  type ComponentType,
  type MouseEvent,
  type ReactNode
} from 'react';
import {
  formatWorkflowNodeLatency,
  workflowFailurePresentation,
  workflowNodeRuntimePresentation,
  type WorkflowNodeRuntimeState
} from '../model/workflowExecutionPresentation';
import { presentWorkflowIssue } from '../model/workflowIssuePresentation';
import type {
  WorkflowValidationIssue,
  WorkflowValidationReason
} from '../model/workflowValidation';
import {
  FailurePolicyControl,
  FixedOutputPortField,
  EnterpriseRequestInputField,
  ExtensionRequestInputField,
  InputBindingsField,
  KnowledgeRetrieveQueryField,
  MemoryReadInputField,
  MemoryWriteInputField,
  MessageReplyContentField,
  NODE_FORM_PROFILES,
  NodeConfiguration,
  OutputPortsField,
  SingleInputBindingField,
  WorkflowEndInputBindingField,
  type NodeFormProfile
} from './FlowgramNodeConfiguration';

interface FlowgramNodeFormProps {
  kind: WorkflowNativeNodeKind;
  title: string;
  description: string;
  icon?: ComponentType<{ size?: number; className?: string; 'aria-hidden'?: boolean }>;
}

export interface FlowgramNodeRenderState {
  id: string;
  inspectorTarget?: HTMLElement | null;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  displayName?: import('@keeco/contracts').AssetText;
  readOnly: boolean;
  selected: boolean;
  expanded: boolean;
  toggleExpand: () => void;
  inputPorts: readonly string[];
  outputPorts: readonly string[];
  issueCount: number;
  issueSummary?: string;
  issues: readonly WorkflowValidationIssue[];
  runtime?: WorkflowNodeRuntimeState;
  connectionState: 'connected' | 'disconnected';
  serialStep?: number;
  serialStepCount: number;
  onDuplicate?: () => void;
  onDelete?: () => void;
  authorizationGroup?: {
    groupId: string;
    collapsed: boolean;
    legacy?: boolean;
    onToggle: () => void;
  };
}

export const FlowgramNodeRenderContext = createContext<FlowgramNodeRenderState | null>(null);

function NodeFormSurface({
  target,
  title,
  icon,
  onClose,
  children
}: {
  target?: HTMLElement | null;
  title: string;
  icon?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!target)
    return (
      <AdaptiveFormPanel title={title} onClose={onClose}>
        {children}
      </AdaptiveFormPanel>
    );
  return createPortal(
    <aside className="workflow-console-settings" aria-label={title}>
      <header className="workflow-settings-heading">
        {icon}
        <h2>{title}</h2>
      </header>
      <div className="workflow-settings-scroll">{children}</div>
    </aside>,
    target
  );
}

/**
 * FlowGram best-practice interaction: the compact node is the form summary,
 * while the explicit control at the far left expands the complete form in
 * place. Form state remains owned by FlowGram even while the body is not
 * rendered.
 */
export function FlowgramNodeForm({ kind, title, icon: Icon }: FlowgramNodeFormProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const nodeRender = useContext(FlowgramNodeRenderContext);
  if (!nodeRender) {
    throw new Error('FlowgramNodeForm must render inside FlowgramNodeRenderContext');
  }
  const {
    id,
    readOnly,
    selected,
    expanded,
    toggleExpand,
    inputPorts,
    outputPorts,
    issueCount,
    issueSummary,
    issues,
    runtime,
    connectionState,
    serialStep,
    serialStepCount,
    onDuplicate,
    onDelete,
    authorizationGroup
  } = nodeRender;
  const isAuthorizationGroup = Boolean(authorizationGroup);
  const inspectorTarget = expanded ? null : nodeRender.inspectorTarget;
  const nodeTitle = isAuthorizationGroup
    ? '授权 SDK'
    : localizedAssetField(nodeRender, 'displayName', i18n.language).trim() || title;
  const EffectiveIcon = isAuthorizationGroup ? ShieldCheck : Icon;
  const bodyId = `flowgram-node-form-${toDomId(id)}`;
  const profile = NODE_FORM_PROFILES[kind];
  const validationReasons = new Set<WorkflowValidationReason>(
    issues.flatMap(({ reason }) => (reason ? [reason] : []))
  );
  const runtimePresentation = runtime ? workflowNodeRuntimePresentation(runtime.status) : undefined;
  // A sub-workflow node surfaces its child execution's failure through
  // childFailureCode; the observability, session and debug surfaces fall back to
  // it, so the canvas node must not read a failed child as healthy.
  const runtimeFailureCode = runtime?.failureCode || runtime?.childFailureCode;
  const runtimeFailure = runtimeFailureCode
    ? workflowFailurePresentation(runtimeFailureCode)
    : undefined;
  const controlPortCount = Math.max(inputPorts.length, outputPorts.length);
  const compactMinHeight = Math.max(86, controlPortCount * 28 + 30);

  const handleToggle = (event: MouseEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (authorizationGroup) authorizationGroup.onToggle();
    else toggleExpand();
  };

  const locateValidationReason = (reason: WorkflowValidationReason) => {
    const target = document
      .getElementById(bodyId)
      ?.querySelector<HTMLElement>(`[data-workflow-validation-reason="${reason}"]`);
    if (!target) return;
    target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    const focusable = [
      'textarea:not([disabled])',
      'input:not([type="hidden"]):not([disabled])',
      '[contenteditable="true"]',
      '[role="combobox"]:not([aria-disabled="true"])',
      'button:not([disabled])',
      '[tabindex]:not([tabindex="-1"])'
    ]
      .map((selector) => target.querySelector<HTMLElement>(selector))
      .find((element) => element !== null);
    (focusable ?? target).focus({ preventScroll: true });
  };

  return (
    <article
      className="agent-flow-node-form"
      data-flowgram-node-form={kind}
      data-flowgram-node-expanded={String(expanded)}
      data-flowgram-node-selected={String(selected)}
      data-node-issue-count={issueCount || undefined}
      data-node-run-status={runtime?.status}
      aria-label={interfaceCopy('{{v0}}节点表单', { v0: nodeTitle })}
      style={{ minHeight: compactMinHeight }}
    >
      {onDuplicate || onDelete ? (
        <div
          className="agent-flow-node-actions"
          aria-label={interfaceCopy('{{v0}}节点操作', { v0: nodeTitle })}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {onDuplicate ? (
            <Tooltip title={interfaceCopy('复制节点（⌘ / Ctrl + D）')}>
              <Button
                type="text"
                size="small"
                icon={<Copy size={16} aria-hidden />}
                aria-label={interfaceCopy('复制{{v0}}节点', { v0: nodeTitle })}
                aria-keyshortcuts="Control+D Meta+D"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onDuplicate();
                }}
              />
            </Tooltip>
          ) : null}
          {onDelete ? (
            <Popconfirm
              title={interfaceCopy('删除“{{v0}}”节点？', { v0: nodeTitle })}
              description={interfaceCopy('串行前后步骤会自动衔接；分支连线会随节点移除。')}
              okText={interfaceCopy('删除')}
              cancelText={interfaceCopy('取消')}
              okButtonProps={{ danger: true }}
              onConfirm={onDelete}
            >
              <Tooltip title={interfaceCopy('删除节点（Delete）')}>
                <Button
                  type="text"
                  size="small"
                  danger
                  icon={<Trash2 size={16} aria-hidden />}
                  aria-label={interfaceCopy('删除{{v0}}节点', { v0: nodeTitle })}
                  aria-keyshortcuts="Delete Backspace"
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                />
              </Tooltip>
            </Popconfirm>
          ) : null}
        </div>
      ) : null}
      <header className="agent-flow-node-heading">
        <span className="agent-flow-node-icon">
          {EffectiveIcon ? <EffectiveIcon size={18} aria-hidden /> : null}
        </span>
        <div className="agent-flow-node-title">
          <div className="agent-flow-node-title-line">
            <strong
              title={
                localizedAssetField(nodeRender, 'displayName', i18n.language).trim()
                  ? `${nodeTitle} · ${title}`
                  : undefined
              }
            >
              {nodeTitle}
            </strong>
            {serialStep ? (
              <span
                className="agent-flow-node-serial-step"
                title={interfaceCopy('串行执行第 {{v0}} 步，共 {{v1}} 步', {
                  v0: serialStep,
                  v1: serialStepCount
                })}
                aria-label={interfaceCopy('串行执行第 {{v0}} 步，共 {{v1}} 步', {
                  v0: serialStep,
                  v1: serialStepCount
                })}
              >
                {serialStep} / {serialStepCount}
              </span>
            ) : connectionState === 'disconnected' ? (
              <span
                className="agent-flow-node-connection-state"
                title={interfaceCopy('当前节点不会从开始节点获得执行信号')}
              >
                {interfaceCopy('未接入')}
              </span>
            ) : null}
          </div>
          {!isAuthorizationGroup && profile.summary !== nodeTitle ? (
            <small>{profile.summary}</small>
          ) : null}
        </div>
        <div className="agent-flow-node-heading-trailing">
          {issueCount > 0 ? (
            <span
              className="agent-flow-node-issue-badge"
              aria-label={interfaceCopy('{{v0}} 个节点问题', { v0: issueCount })}
              title={issueSummary ?? interfaceCopy('{{v0}} 个节点问题', { v0: issueCount })}
            >
              <AlertCircle size={13} aria-hidden />
              {issueCount}
            </span>
          ) : null}
        </div>
        <Button
          type="text"
          size="small"
          className="agent-flow-node-expand"
          icon={
            expanded ? (
              <ChevronDown size={15} aria-hidden />
            ) : (
              <ChevronRight size={15} aria-hidden />
            )
          }
          aria-label={
            isAuthorizationGroup
              ? authorizationGroup?.legacy
                ? interfaceCopy('收起为授权 SDK')
                : interfaceCopy('{{v0}}授权 SDK 详情', {
                    v0: authorizationGroup?.collapsed
                      ? interfaceCopy('展开')
                      : interfaceCopy('收起')
                  })
              : interfaceCopy('{{v0}}{{v1}}节点', {
                  v0: expanded ? interfaceCopy('折叠') : interfaceCopy('展开'),
                  v1: nodeTitle
                })
          }
          aria-expanded={isAuthorizationGroup ? !authorizationGroup?.collapsed : expanded}
          aria-controls={bodyId}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={handleToggle}
        />
      </header>

      {isAuthorizationGroup ? <AuthorizationGroupSummary readOnly={readOnly} /> : null}

      {!isAuthorizationGroup && runtime && runtimePresentation ? (
        <StatusNotice
          as="div"
          tone="info"
          className="agent-flow-node-runtime-status"
          role="status"
          aria-label={interfaceCopy('{{v0}}节点试运行结果', { v0: nodeTitle })}
          aria-live="polite"
        >
          <Popover
            placement="bottomLeft"
            trigger="click"
            destroyOnHidden
            content={<NodeRuntimeDetails title={nodeTitle} runtime={runtime} />}
          >
            <ControlButton
              htmlType="button"
              className={`agent-flow-node-runtime ${runtimePresentation.tone}`}
              aria-label={interfaceCopy('查看{{v0}}节点运行详情', { v0: nodeTitle })}
              onMouseDown={(event) => event.stopPropagation()}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <span className="agent-flow-node-runtime-dot" aria-hidden />
              <strong>{runtimePresentation.label}</strong>
              {runtime.attemptNumber > 1 ? (
                <span>
                  {interfaceCopy('第 ')}
                  {runtime.attemptNumber}
                  {interfaceCopy(' 次')}
                </span>
              ) : null}
              {typeof runtime.latencyMillis === 'number' ? (
                <span>{formatWorkflowNodeLatency(runtime.latencyMillis)}</span>
              ) : null}
              {runtimeFailure ? (
                <span
                  className="agent-flow-node-runtime-reason"
                  title={interfaceCopy('失败码：{{v0}}', { v0: runtimeFailureCode })}
                >
                  {runtimeFailure.title}
                </span>
              ) : null}
              <ChevronRight size={12} className="agent-flow-node-runtime-more" aria-hidden />
            </ControlButton>
          </Popover>
        </StatusNotice>
      ) : null}

      {!isAuthorizationGroup && (expanded || inspectorTarget) ? (
        <NodeFormSurface
          target={inspectorTarget}
          title={inspectorTarget ? title : interfaceCopy('{{v0}}节点配置', { v0: nodeTitle })}
          icon={EffectiveIcon ? <EffectiveIcon size={20} aria-hidden /> : null}
          onClose={toggleExpand}
        >
          <div
            id={bodyId}
            className="agent-flow-node-interactive"
            data-flowgram-node-interactive
            data-flowgram-node-form-body
            role="region"
            aria-label={interfaceCopy('{{v0}}节点配置', { v0: nodeTitle })}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
          >
            <Field<import('@keeco/contracts').AssetText | undefined>
              name="displayName"
              render={({
                field
              }: FieldRenderProps<import('@keeco/contracts').AssetText | undefined>) => (
                <label className="agent-flow-node-name-field">
                  <span className="agent-flow-node-field-label">
                    <span>
                      {inspectorTarget ? interfaceCopy('节点名称') : interfaceCopy('步骤名称')}
                    </span>
                  </span>
                  <Field<import('@keeco/contracts').AssetI18n | undefined>
                    name="i18n"
                    render={({ field: translationField }) => (
                      <LocalizedTextInput
                        field="displayName"
                        translationLabel={inspectorTarget ? interfaceCopy('多语言名称') : undefined}
                        i18n={translationField.value}
                        onI18nChange={translationField.onChange}
                        label={interfaceCopy('步骤名称')}
                        value={typeof field.value === 'string' ? field.value : ''}
                        maxLength={80}
                        disabled={readOnly}
                        onChange={field.onChange}
                      />
                    )}
                  />
                </label>
              )}
            />
            <NodeValidationIssues kind={kind} issues={issues} onLocate={locateValidationReason} />
            {profile.configTitle ? (
              <NodeFormSection configuration>
                <NodeConfiguration
                  kind={kind}
                  nodeId={id}
                  validationReasons={validationReasons}
                  advanced={<NodeDataSettings kind={kind} nodeId={id} profile={profile} compact />}
                />
              </NodeFormSection>
            ) : (
              <NodeDataSettings kind={kind} nodeId={id} profile={profile} />
            )}
          </div>
        </NodeFormSurface>
      ) : null}

      <footer className="agent-flow-node-meta">
        <span className="agent-flow-node-port-summary">
          <Field<WorkflowNodeSpec['inputs']>
            name="inputs"
            render={({ field }: FieldRenderProps<WorkflowNodeSpec['inputs']>) => (
              <span>
                {field.value?.length ?? 0}
                {interfaceCopy(' 输入')}
              </span>
            )}
          />
          <Field<WorkflowNodeSpec['outputs']>
            name="outputs"
            render={({ field }: FieldRenderProps<WorkflowNodeSpec['outputs']>) => (
              <span>
                {field.value?.length ?? 0}
                {interfaceCopy(' 输出')}
              </span>
            )}
          />
        </span>
      </footer>
    </article>
  );
}

function AuthorizationGroupSummary({ readOnly }: { readOnly: boolean }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <Field<WorkflowNodeSpec['inputs']>
      name="inputs"
      render={({ field }: FieldRenderProps<WorkflowNodeSpec['inputs']>) => {
        const request = field.value.find(({ name }) => name === 'request');
        const values = authorizationRequestValues(request?.expression);
        const update = (name: 'message' | 'sources' | 'maxRecords', raw: string) => {
          field.onChange(updateAuthorizationRequest(field.value, name, raw));
        };
        return (
          <section
            className="agent-authorization-group-summary"
            aria-label={interfaceCopy('授权 SDK 配置')}
          >
            <div className="agent-authorization-group-policy">
              <strong>{interfaceCopy('审批策略')}</strong>
              <span>{interfaceCopy('敏感数据需要当前登录用户确认；超时 1 小时自动拒绝。')}</span>
            </div>
            <label>
              <span>{interfaceCopy('查询内容')}</span>
              <Input
                size="small"
                value={values.message}
                disabled={readOnly}
                placeholder={interfaceCopy('输入内容，或 {{上游节点.字段}}')}
                aria-label={interfaceCopy('授权 SDK 查询内容')}
                status={values.message.trim() ? undefined : 'error'}
                onChange={(event) => update('message', event.target.value)}
              />
              {!values.message.trim() ? (
                <small>{interfaceCopy('请绑定或填写需要授权访问的查询内容。')}</small>
              ) : null}
            </label>
            <label>
              <span>{interfaceCopy('记忆来源')}</span>
              <Input
                size="small"
                value={values.sources}
                disabled={readOnly}
                placeholder={interfaceCopy('qwen（多个来源以逗号分隔）')}
                aria-label={interfaceCopy('授权 SDK 记忆来源')}
                onChange={(event) => update('sources', event.target.value)}
              />
            </label>
            <label>
              <span>{interfaceCopy('最大返回条数')}</span>
              <Input
                size="small"
                inputMode="numeric"
                value={values.maxRecords}
                disabled={readOnly}
                placeholder={interfaceCopy('由策略决定')}
                aria-label={interfaceCopy('授权 SDK 最大返回条数')}
                onChange={(event) => update('maxRecords', event.target.value)}
              />
            </label>
          </section>
        );
      }}
    />
  );
}

function authorizationRequestValues(
  expression: WorkflowNodeSpec['inputs'][number]['expression'] | undefined
) {
  const fields = expression?.kind === 'object' ? expression.object.fields : [];
  const read = (name: string) => fields.find((field) => field.name === name)?.value;
  const message = read('message');
  const sources = read('sources');
  const maxRecords = read('maxRecords');
  return {
    message:
      message?.kind === 'ref'
        ? `{{${message.ref.reference}}}`
        : message?.kind === 'literal' && message.literal.value.kind === 'string'
          ? (message.literal.value.string ?? '')
          : '',
    sources:
      sources?.kind === 'array'
        ? sources.array.items
            .flatMap((item) =>
              item.kind === 'literal' && item.literal.value.kind === 'string'
                ? [item.literal.value.string ?? '']
                : []
            )
            .join(', ')
        : '',
    maxRecords:
      maxRecords?.kind === 'literal' && maxRecords.literal.value.kind === 'integer'
        ? String(maxRecords.literal.value.integer ?? '')
        : ''
  };
}

function updateAuthorizationRequest(
  inputs: WorkflowNodeSpec['inputs'],
  name: 'message' | 'sources' | 'maxRecords',
  raw: string
): WorkflowNodeSpec['inputs'] {
  const next = structuredClone(inputs);
  const index = next.findIndex(({ name: inputName }) => inputName === 'request');
  if (index < 0) return next;
  const request = next[index]!;
  const expression =
    request.expression.kind === 'object'
      ? request.expression
      : { kind: 'object' as const, object: { fields: [] } };
  const fields = expression.object.fields.filter((field) => field.name !== name);
  const normalized = raw.trim();
  if (name === 'message') {
    const binding = normalized.match(/^\{\{(.+)\}\}$/);
    fields.push({
      name,
      value: binding
        ? { kind: 'ref', ref: { reference: binding[1]!.trim() } }
        : { kind: 'literal', literal: { value: { kind: 'string', string: raw } } }
    });
  } else if (name === 'sources') {
    fields.push({
      name,
      value: {
        kind: 'array',
        array: {
          items: raw
            .split(',')
            .map((value) => value.trim())
            .filter(Boolean)
            .map((string) => ({
              kind: 'literal' as const,
              literal: { value: { kind: 'string' as const, string } }
            }))
        }
      }
    });
  } else if (/^\d+$/.test(normalized)) {
    fields.push({
      name,
      value: {
        kind: 'literal',
        literal: { value: { kind: 'integer', integer: Number.parseInt(normalized, 10) } }
      }
    });
  }
  next[index] = { ...request, expression: { ...expression, object: { fields } } };
  return next;
}

function NodeRuntimeDetails({
  title,
  runtime
}: {
  title: string;
  runtime: WorkflowNodeRuntimeState;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const presentation = workflowNodeRuntimePresentation(runtime.status);
  // A sub-workflow node surfaces its child execution's failure through
  // childFailureCode; the details must not read a failed child as healthy.
  const failureCode = runtime.failureCode || runtime.childFailureCode;
  const failure = failureCode ? workflowFailurePresentation(failureCode) : undefined;
  const output = runtime.output === undefined ? undefined : readableRuntimeOutput(runtime.output);
  return (
    <section
      className="agent-flow-node-runtime-details"
      role="region"
      aria-label={interfaceCopy('{{v0}}节点运行详情', { v0: title })}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <header>
        <div>
          <strong>{title}</strong>
          <span className={presentation.tone}>{presentation.label}</span>
        </div>
        {runtime.nodeRunId ? (
          <small title={runtime.nodeRunId}>
            {interfaceCopy('运行记录 ')}
            {compactRuntimeRef(runtime.nodeRunId)}
          </small>
        ) : null}
      </header>
      <div className="agent-flow-node-runtime-facts">
        {runtime.attemptNumber > 1 ? (
          <span>
            {interfaceCopy('第 ')}
            {runtime.attemptNumber}
            {interfaceCopy(' 次尝试')}
          </span>
        ) : null}
        {typeof runtime.iteration === 'number' && runtime.iteration > 0 ? (
          <span>
            {interfaceCopy('第 ')}
            {runtime.iteration + 1}
            {interfaceCopy(' 轮')}
          </span>
        ) : null}
        {typeof runtime.latencyMillis === 'number' ? (
          <span>{formatWorkflowNodeLatency(runtime.latencyMillis)}</span>
        ) : null}
      </div>
      {failure ? (
        <StatusNotice tone="error" className="agent-flow-node-runtime-failure">
          <strong>{failure.title}</strong>
          <span>{failure.guidance}</span>
          {runtime.failureCode ? (
            <code>
              {interfaceCopy('失败码：')}
              {runtime.failureCode}
            </code>
          ) : null}
          {runtime.childFailureCode ? (
            <code>
              {interfaceCopy('子工作流失败码：')}
              {runtime.childFailureCode}
            </code>
          ) : null}
          {runtime.childExecutionId ? (
            <small title={runtime.childExecutionId}>
              {interfaceCopy('子工作流执行：')}
              {compactRuntimeRef(runtime.childExecutionId)}
            </small>
          ) : null}
        </StatusNotice>
      ) : null}
      {output !== undefined ? (
        <div className="agent-flow-node-runtime-output">
          <strong>{interfaceCopy('最终输出')}</strong>
          <pre>{output}</pre>
        </div>
      ) : null}
      {runtime.io ? (
        <div className="agent-flow-node-runtime-io">
          <div>
            <strong>
              {runtime.io.redacted
                ? interfaceCopy('数据已脱敏，仅保留摘要')
                : interfaceCopy('运行数据摘要')}
            </strong>
            <small>{runtime.io.policy}</small>
          </div>
          <dl>
            {runtime.io.inputDigest ? (
              <>
                <dt>{interfaceCopy('输入')}</dt>
                <dd title={runtime.io.inputDigest}>{compactRuntimeRef(runtime.io.inputDigest)}</dd>
              </>
            ) : null}
            {runtime.io.outputDigest ? (
              <>
                <dt>{interfaceCopy('输出')}</dt>
                <dd title={runtime.io.outputDigest}>
                  {compactRuntimeRef(runtime.io.outputDigest)}
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : output === undefined ? (
        <StatusNotice as="small" tone="neutral" className="agent-flow-node-runtime-empty">
          {interfaceCopy('当前节点没有可展示的明文结果，可在执行详情中查看完整运行证据。')}
        </StatusNotice>
      ) : null}
    </section>
  );
}

function readableRuntimeOutput(value: WorkflowNodeRuntimeState['output']): string {
  if (typeof value === 'string') return value;
  if (value && !Array.isArray(value) && typeof value === 'object') {
    for (const key of ['answer', 'output', 'content', 'text']) {
      const candidate = value[key];
      if (typeof candidate === 'string') return candidate;
    }
  }
  return JSON.stringify(value, null, 2);
}

function compactRuntimeRef(value: string): string {
  if (value.length <= 20) return value;
  return `${value.slice(0, 10)}…${value.slice(-7)}`;
}

function NodeValidationIssues({
  kind,
  issues,
  onLocate
}: {
  kind: WorkflowNativeNodeKind;
  issues: readonly WorkflowValidationIssue[];
  onLocate: (reason: WorkflowValidationReason) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (issues.length === 0) return null;
  const actionItems = issues
    .map((issue) => ({
      issue,
      presentation: presentWorkflowIssue(issue, kind)
    }))
    .sort((left, right) => nodeIssuePriority(left.issue.code) - nodeIssuePriority(right.issue.code))
    .filter(
      ({ presentation }, index, items) =>
        items.findIndex(
          ({ presentation: candidate }) =>
            candidate.title === presentation.title && candidate.guidance === presentation.guidance
        ) === index
    );
  const visibleIssues = actionItems.slice(0, 4);
  const remaining = actionItems.length - visibleIssues.length;
  return (
    <section
      className="agent-flow-node-validation"
      role="alert"
      aria-label={interfaceCopy('节点校验问题')}
      aria-live="polite"
    >
      <div className="agent-flow-node-validation-heading">
        <AlertCircle size={14} aria-hidden />
        <strong>{interfaceCopy('完成这一步')}</strong>
        <span>
          {actionItems.length}
          {interfaceCopy(' 项待补全')}
        </span>
      </div>
      <ul>
        {visibleIssues.map(({ issue, presentation }) => {
          const locatable =
            issue.reason !== undefined && LOCATABLE_NODE_VALIDATION_REASONS.has(issue.reason);
          const content = (
            <>
              <strong>{presentation.title}</strong>
              <span>{presentation.guidance}</span>
            </>
          );
          return (
            <li key={`${issue.code}:${issue.path}:${issue.message}`}>
              {locatable && issue.reason ? (
                <ControlButton
                  htmlType="button"
                  className="agent-flow-node-validation-action"
                  aria-label={interfaceCopy('处理：{{v0}}', { v0: presentation.title })}
                  onClick={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onLocate(issue.reason!);
                  }}
                >
                  {content}
                  <small>{interfaceCopy('去处理')}</small>
                </ControlButton>
              ) : (
                content
              )}
            </li>
          );
        })}
      </ul>
      {remaining > 0 ? (
        <small>
          {interfaceCopy('还有 ')}
          {remaining}
          {interfaceCopy(' 项，可在底部“问题”入口继续查看。')}
        </small>
      ) : null}
    </section>
  );
}

const LOCATABLE_NODE_VALIDATION_REASONS: ReadonlySet<WorkflowValidationReason> = new Set([
  'prompt_template_required',
  'model_required',
  'model_input_required',
  'decision_predicate_required',
  'transform_expression_required',
  'transform_output_invalid',
  'output_result_required',
  'loop_collection_required',
  'loop_collection_invalid',
  'tool_loop_calls_required',
  'tool_loop_calls_invalid',
  'plugin_required',
  'plugin_operation_unavailable',
  'enterprise_configuration_required',
  'enterprise_input_required',
  'approval_approver_required',
  'knowledge_source_required',
  'memory_query_required',
  'memory_recall_limit_invalid',
  'memory_message_role_invalid',
  'memory_content_required',
  'message_reply_content_required',
  'join_merge_source_required'
]);

function nodeIssuePriority(code: WorkflowValidationIssue['code']) {
  if (code === 'unresolved_dependency') return 0;
  if (code === 'configuration_mismatch') return 1;
  if (
    code === 'variable_not_found' ||
    code === 'variable_out_of_scope' ||
    code === 'expression_invalid' ||
    code === 'schema_not_found' ||
    code === 'type_mismatch'
  ) {
    return 2;
  }
  return 3;
}

function NodeDataSettings(props: {
  kind: WorkflowNativeNodeKind;
  nodeId: string;
  profile: NodeFormProfile;
  compact?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return ENTERPRISE_ACTION_NODE_KINDS.has(props.kind) ? (
    <Field<EnterpriseActionConfig>
      name="config.enterpriseAction"
      render={({ field }: FieldRenderProps<EnterpriseActionConfig>) => (
        <NodeDataSettingsBody {...props} extension={field.value?.setupMode === 'extension'} />
      )}
    />
  ) : (
    <NodeDataSettingsBody {...props} />
  );
}

function NodeDataSettingsBody({
  kind,
  nodeId,
  profile,
  compact = false,
  extension = false
}: {
  kind: WorkflowNativeNodeKind;
  nodeId: string;
  profile: NodeFormProfile;
  compact?: boolean;
  extension?: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const Section = compact ? NodeSettingsGroup : NodeFormSection;
  const enterpriseAction = ENTERPRISE_ACTION_NODE_KINDS.has(kind);
  const fixedInput =
    kind === 'Input' ||
    kind === 'Output' ||
    kind === 'ModelCall' ||
    kind === 'End' ||
    (enterpriseAction && !extension);
  const fixedOutput =
    kind === 'Start' ||
    kind === 'Input' ||
    kind === 'Output' ||
    kind === 'Prompt' ||
    kind === 'ModelCall' ||
    kind === 'Transform' ||
    kind === 'MemoryRead' ||
    kind === 'MessageReply' ||
    kind === 'AuthorizationProbe' ||
    (enterpriseAction && !extension);
  return (
    <>
      {profile.inputTitle ? (
        <Section
          title={compact ? interfaceCopy('输入映射') : profile.inputTitle}
          meta={
            <Field<WorkflowNodeSpec['inputs']>
              name="inputs"
              render={({ field }: FieldRenderProps<WorkflowNodeSpec['inputs']>) => (
                <span>
                  {field.value?.length ?? 0}
                  {interfaceCopy(' 项')}
                </span>
              )}
            />
          }
        >
          {kind === 'MemoryRead' ? (
            <MemoryReadInputField />
          ) : kind === 'MemoryWrite' ? (
            <MemoryWriteInputField />
          ) : kind === 'MessageReply' ? (
            <MessageReplyContentField />
          ) : kind === 'KnowledgeRetrieve' ? (
            <KnowledgeRetrieveQueryField />
          ) : extension ? (
            <ExtensionRequestInputField nodeId={nodeId} />
          ) : enterpriseAction ? (
            <EnterpriseRequestInputField
              kind={
                kind as
                  | 'WebhookCall'
                  | 'SendEmail'
                  | 'SendMessage'
                  | 'DocumentOperation'
                  | 'SpreadsheetOperation'
              }
            />
          ) : PLUGIN_CALL_NODE_KINDS.has(kind) ? (
            <InputBindingsField
              title={interfaceCopy('操作参数')}
              empty="无参数"
              addLabel="添加操作参数"
              itemLabel="操作参数"
              nameLabel="插件参数名"
              nameHint="需与所选操作的说明保持一致"
            />
          ) : kind === 'End' ? (
            <WorkflowEndInputBindingField />
          ) : fixedInput ? (
            <SingleInputBindingField title={interfaceCopy('输入')} />
          ) : (
            <InputBindingsField title={interfaceCopy('输入')} />
          )}
        </Section>
      ) : null}
      {profile.outputTitle ? (
        <Section
          title={compact ? interfaceCopy('输出定义') : profile.outputTitle}
          meta={
            <Field<WorkflowNodeSpec['outputs']>
              name="outputs"
              render={({ field }: FieldRenderProps<WorkflowNodeSpec['outputs']>) => (
                <span>
                  {field.value?.length ?? 0}
                  {interfaceCopy(' 项')}
                </span>
              )}
            />
          }
        >
          {fixedOutput ? (
            <FixedOutputPortField title={interfaceCopy('输出')} editable={kind === 'Transform'} />
          ) : (
            <OutputPortsField title={interfaceCopy('输出')} />
          )}
        </Section>
      ) : null}
      {profile.failurePolicy ? (
        <Section title={interfaceCopy('失败处理')}>
          <FailurePolicyControl />
        </Section>
      ) : null}
    </>
  );
}

function NodeFormSection({
  title,
  meta,
  configuration = false,
  children
}: {
  title?: string;
  meta?: ReactNode;
  configuration?: boolean;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <section
      className={`agent-flow-node-section${
        configuration ? ' agent-flow-node-section--configuration' : ''
      }`}
    >
      {title ? (
        <div className="agent-flow-node-section-heading">
          <strong>{title}</strong>
          {meta ? <small>{meta}</small> : null}
        </div>
      ) : null}
      <div className="agent-flow-node-section-content">{children}</div>
    </section>
  );
}

function NodeSettingsGroup({
  title,
  meta,
  children
}: {
  title: string;
  meta?: ReactNode;
  children: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <section className="agent-flow-node-settings-group">
      <div className="agent-flow-node-settings-group-heading">
        <strong>{title}</strong>
        {meta ? <small>{meta}</small> : null}
      </div>
      <div className="agent-flow-node-settings-group-content">{children}</div>
    </section>
  );
}

function toDomId(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '-');
}

const CONFIG_KEY_BY_KIND: Partial<Record<WorkflowNativeNodeKind, string>> = {
  Prompt: 'prompt',
  ModelCall: 'modelCall',
  Transform: 'transform',
  Condition: 'condition',
  Router: 'router',
  Loop: 'loop',
  Parallel: 'parallel',
  Join: 'join',
  PluginCall: 'pluginCall',
  WebhookCall: 'enterpriseAction',
  SendEmail: 'enterpriseAction',
  SendMessage: 'enterpriseAction',
  DocumentOperation: 'enterpriseAction',
  SpreadsheetOperation: 'enterpriseAction',
  KnowledgeRetrieve: 'knowledgeRetrieve',
  MemoryRead: 'memoryRead',
  MemoryWrite: 'memoryWrite',
  AgentCall: 'agentCall',
  SubWorkflow: 'subWorkflow',
  HumanApproval: 'humanApproval',
  Wait: 'wait',
  Schedule: 'schedule',
  EventReceive: 'eventReceive',
  Checkpoint: 'checkpoint',
  Compensate: 'compensate',
  ArtifactExecution: 'artifactExecution',
  ToolLoop: 'toolLoop',
  VariableAggregator: 'variableAggregator',
  IntentDetector: 'intentDetector',
  Text: 'text',
  Json: 'json',
  Batch: 'batch',
  Question: 'question'
};

const PLUGIN_CALL_NODE_KINDS: ReadonlySet<WorkflowNativeNodeKind> = new Set(['PluginCall']);

const ENTERPRISE_ACTION_NODE_KINDS: ReadonlySet<WorkflowNativeNodeKind> = new Set([
  'WebhookCall',
  'SendEmail',
  'SendMessage',
  'DocumentOperation',
  'SpreadsheetOperation'
]);

function validateConfig(kind: WorkflowNativeNodeKind, value: unknown) {
  if (!isRecord(value)) throw new Error('节点配置必须是 JSON 对象');
  const key = CONFIG_KEY_BY_KIND[kind];
  const keys = Object.keys(value);
  if (!key) {
    if (keys.length > 0) throw new Error('该节点配置必须为空对象');
    return;
  }
  if (keys.length !== 1 || keys[0] !== key || !isRecord(value[key])) {
    throw new Error(`配置必须且只能包含 ${key}`);
  }
}

function validateInputs(value: unknown) {
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        !isRecord(item) ||
        typeof item.name !== 'string' ||
        typeof item.schemaRef !== 'string' ||
        !isRecord(item.expression)
    )
  ) {
    throw new Error('输入项必须包含 name、schemaRef 和 expression');
  }
}

function validateOutputs(value: unknown) {
  if (
    !Array.isArray(value) ||
    value.some(
      (item) =>
        !isRecord(item) || typeof item.name !== 'string' || typeof item.schemaRef !== 'string'
    )
  ) {
    throw new Error('输出项必须包含 name 和 schemaRef');
  }
}

export function validateFlowgramNodeConfig(kind: WorkflowNativeNodeKind, value: unknown) {
  return validationMessage(() => validateConfig(kind, value));
}

export function validateFlowgramNodeInputs(value: unknown) {
  return validationMessage(() => validateInputs(value));
}

export function validateFlowgramNodeOutputs(value: unknown) {
  return validationMessage(() => validateOutputs(value));
}

function validationMessage(validate: () => void) {
  try {
    validate();
    return undefined;
  } catch (reason) {
    return reason instanceof Error ? reason.message : '节点表单数据无效';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
