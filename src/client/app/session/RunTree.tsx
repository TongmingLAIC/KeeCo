import { DeviceWeather } from '../genui/DeviceWeather';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BranchEvidence } from './ExecutionRelation';
import { ApprovalResult } from '../genui/ApprovalResult';
import { ClockResultsContext } from '../genui/DeviceClockResult';
import { ProcessGroupContext } from '@keeco/components/advanced/conversation/dsh/groupContext';
import { localizedAssetField, projectFileActivity } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

import {
  localizedAsset,
  sessionPluginLifecycleSchema,
  type SessionPluginProduct
} from '@keeco/contracts';
import { useTranslation } from 'react-i18next';
/** Durable call facts presented as quiet summaries and bounded execution cards. */
import { useContext, useId, useState, type JSX, type ReactNode } from 'react';
import { EnterpriseResourceMark } from '@keeco/components/basic/EnterpriseResourceMark';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import type { SessionCallOwner } from '@keeco/client-ui';
import { DeviceCodeCopy } from '../genui/DeviceCodeCopy';
import type { SessionItemView } from './types';
import {
  callFamily,
  directCallChildren,
  callVerb,
  presentCall,
  officeTargetName,
  formatCallValue,
  record,
  externalActivityName,
  hasPendingApproval,
  parallelDelegations
} from './callPresentation';
import { callFile, callOutputText } from './callFilePresentation';
import { SessionAttachment } from './SessionAttachment';
import HostToolRow from './dsh/HostToolRow';
import { ToolPermissionRecord } from './dsh/ToolPermissionRecord';
import { formatBytes } from './toolDraft';
import { ToolBody } from './dsh/ToolBody';
import detailCss from '@keeco/components/advanced/conversation/dsh/ToolDetails.module.css';
import css from '@keeco/components/advanced/conversation/dsh/ToolRow.module.css';
import ToolResult from './tool-presentation/ToolResult';
import ToolFileLink from './tool-presentation/ToolFileLink';
import { ToolPluginLink } from './ToolPluginLink';
import { PluginIdentityIcon } from '../plugins/catalog/PluginIdentityIcon';
import { toolIcon } from './tool-presentation/toolIcon';
import { toolFailureText } from './executionFailure';
import A2uiSurface from '@keeco/components/advanced/genui/A2uiSurface';
import './tool-presentation/tool.css';

interface RunTreeProps {
  executionRelation?: boolean;
  renderInteraction?: (itemId: string) => ReactNode;
  item: SessionItemView;
  projectId?: string | null | undefined;
  children?: readonly SessionItemView[];
  descendants?: readonly SessionItemView[];
  /** Sub-tasks running side by side; only their steps branch off the baseline. */
  parallel?: ReadonlySet<string>;
  onOpenArtifact?: (resourceId: string, versionRef: string) => void;
  openBrowserResource?: SessionCallOwner['openBrowserResource'];
  /** Plugins may show their own view below a call row. The page turns this off like its other
   * plugin contributions, for remote sessions and revoked connections. */
  callExtensions?: boolean;
}

export default function RunTree(props: RunTreeProps): JSX.Element | null {
  const interaction = props.renderInteraction?.(props.item.itemId);
  const payload = record(props.item.payload);
  const view = presentCall(payload);
  // Recorded model calls are trace data, not steps to display. Keep unresolved
  // failures visible; normal replies and progress have their own presentation.
  if (
    props.executionRelation &&
    view.category === 'model' &&
    !['failed', 'unknown'].includes(view.status)
  )
    return null;
  if (props.executionRelation && typeof payload?.delegationId === 'string') {
    const descendants = props.descendants ?? [];
    return (
      <BranchEvidence item={props.item} calls={callFamily(props.children ?? [], descendants)}>
        {interaction}
        {props.children?.map((child) => (
          <RunTree
            {...props}
            key={child.itemId}
            item={child}
            children={directCallChildren(child.itemId, descendants)}
          />
        ))}
      </BranchEvidence>
    );
  }
  return (
    <>
      <div hidden={hasPendingApproval(props.item.payload) && interaction != null}>
        <ToolCallTree {...props} />
      </div>
      {interaction}
    </>
  );
}

/** The plugin a call names as its provider, when the session recorded it as a loaded plugin.
 * A built-in capability group named as provider has no plugin row: it stays in the details. */
function recordedPlugin(
  provider: string,
  descendants: readonly SessionItemView[]
): { product?: SessionPluginProduct } | undefined {
  for (const item of descendants) {
    const payload = record(item.payload);
    const type = payload?.lastEventType;
    if (payload?.pluginLifecycle === undefined && type !== 'plugin.applied') continue;
    const title = typeof payload?.title === 'string' ? payload.title : '';
    const name = title.replace(/^(?:载入插件|加载插件|加载)\s*/, '');
    const lifecycle = sessionPluginLifecycleSchema.safeParse(payload?.pluginLifecycle);
    const product = lifecycle.success ? lifecycle.data.product : undefined;
    if (
      (title !== name && name === provider) ||
      (product && (product.name === provider || product.packageKey === provider))
    )
      return product ? { product } : {};
  }
  return undefined;
}

function ToolCallTree({
  item,
  projectId,
  children = [],
  descendants = [],
  parallel,
  renderInteraction,
  executionRelation,
  onOpenArtifact,
  openBrowserResource,
  callExtensions
}: RunTreeProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const [inspectFile, setInspectFile] = useState(false);
  const failureId = useId();
  const { i18n } = useTranslation();
  const grouped = useContext(ProcessGroupContext);
  const clock = useContext(ClockResultsContext)?.get(item.itemId);
  const view = presentCall(item.payload, i18n.language);
  const enterpriseProvided = record(item.payload)?.enterpriseProvided === true;
  const linkedFile = callFile(item, descendants);
  const summaryOnly = executionRelation === true || view.category === 'discovery';
  // A delivered report, document or resource stays an accessory beside the row. A plain file
  // is the row's subject, in the conversation as in the relation view.
  const file =
    linkedFile &&
    (linkedFile.reportId ||
      linkedFile.documentId ||
      (linkedFile.resourceId && linkedFile.versionRef))
      ? linkedFile
      : undefined;
  const fileTarget = linkedFile && !file ? linkedFile : undefined;
  const fileActivity = projectFileActivity(view.identity);
  const subject =
    fileActivity || view.category === 'discovery'
      ? view.subject
      : (linkedFile?.name ??
        (view.activity || !summaryOnly ? view.subject : undefined) ??
        officeTargetName(item, descendants));
  if (view.role === 'internal') return null;
  if (
    view.role === 'skill-context' ||
    view.identity === 'skill.read' ||
    view.identity === 'skills-admin.get_skill_revision'
  ) {
    const receipt = record(view.technical);
    const parameters = record(receipt?.parameters);
    const args = record(parameters?.arguments) ?? parameters;
    const name =
      (view.activity ? localizedAsset(view.activity, i18n.language).name : '') ||
      receipt?.skillName ||
      receipt?.name;
    const path = args?.path ?? args?.filePath ?? receipt?.skillPath ?? receipt?.entryPath;
    const status =
      view.status === 'succeeded'
        ? view.role === 'skill-context'
          ? interfaceCopy('已加载技能')
          : interfaceCopy('已读取技能')
        : view.status === 'running'
          ? interfaceCopy('正在读取技能')
          : interfaceCopy('读取技能：{{v0}}', { v0: view.statusLabel });
    const snapshot = view.activity?.skillSnapshot;
    if (view.role === 'skill-context')
      return (
        <div className="sess-tool-call" aria-label={interfaceCopy('本轮技能')}>
          <HostToolRow
            enterpriseProvided={enterpriseProvided}
            label={`${status}${typeof name === 'string' ? `：${name}` : ''}`}
            category="read"
            running={false}
            open={expanded}
            onToggle={() => setExpanded(!expanded)}
          />
          {expanded ? (
            <div className="sess-tool-content">
              {view.activity?.description ? (
                <p className="sess-notice-item">
                  {interfaceCopy('相关流程：')}
                  {localizedAssetField(view.activity, 'description', i18n.language)}
                </p>
              ) : null}
              {snapshot ? (
                <dl aria-label={interfaceCopy('技能生效快照')}>
                  <dt>{interfaceCopy('生效范围')}</dt>
                  <dd>{interfaceCopy('本次运行固定版本')}</dd>
                  <dt>{interfaceCopy('版本')}</dt>
                  <dd>{snapshot.revisionId}</dd>
                  <dt>{interfaceCopy('载入位置')}</dt>
                  <dd>
                    {snapshot.placement === 'reference'
                      ? interfaceCopy('参考资料（不授予权限）')
                      : interfaceCopy('运行指令')}
                  </dd>
                  <dt>{interfaceCopy('核验阶段')}</dt>
                  <dd>
                    {snapshot.stage === 'model-input'
                      ? interfaceCopy('已进入模型输入')
                      : interfaceCopy('已载入运行上下文')}
                  </dd>
                  <dt>{interfaceCopy('内容字符数')}</dt>
                  <dd>{snapshot.characters}</dd>
                  <dt>{interfaceCopy('内容摘要')}</dt>
                  <dd style={{ overflowWrap: 'anywhere' }}>{snapshot.digest}</dd>
                </dl>
              ) : (
                <StatusNotice as="p" tone="warning" className="sess-notice-item">
                  {interfaceCopy('此历史记录未保存内容快照，无法核验加载内容。')}
                </StatusNotice>
              )}
            </div>
          ) : null}
        </div>
      );
    return (
      <p className={`sess-notice-item ${css.skillRead}`} aria-label={interfaceCopy('本轮技能')}>
        <EnterpriseResourceMark enterprise={enterpriseProvided} />
        {status}
        {typeof name === 'string' ? `：${name}` : ''}
        {typeof path === 'string' ? interfaceCopy('；文件：{{v0}}', { v0: path }) : ''}
        {view.activity?.description
          ? interfaceCopy('；相关流程：{{v0}}', {
              v0: localizedAssetField(view.activity, 'description', i18n.language)
            })
          : ''}
        {view.permissionNotice && <ToolPermissionRecord notice={view.permissionNotice} />}
      </p>
    );
  }
  const payload = record(item.payload) ?? {};
  const category = view.rowDisplay?.category ?? view.category;
  const technical = record(view.technical);
  const changedPath = fileTarget?.projectChangePath;
  const projectPath = changedPath ?? fileTarget?.projectReadPath;
  const projectFile =
    projectId && projectPath && !payload.externalActivity
      ? { id: projectId, path: projectPath, change: Boolean(changedPath) }
      : undefined;
  const inspectFileInCall = () => {
    setInspectFile(true);
    setExpanded(true);
  };
  const installationId = record(technical?.plugin)?.installationId;
  const callOwner: SessionCallOwner | undefined =
    callExtensions && item.sessionId
      ? {
          sessionId: item.sessionId,
          itemId: item.itemId,
          ...(typeof payload.runId === 'string' ? { runId: payload.runId } : {}),
          ...(typeof payload.callId === 'string' ? { callId: payload.callId } : {}),
          ...(typeof payload.tool === 'string' ? { tool: payload.tool } : {}),
          ...(typeof installationId === 'string' ? { installationId } : {}),
          identity: view.identity,
          status: view.status,
          ...(openBrowserResource ? { openBrowserResource } : {}),
          ...(view.callResult != null ? { result: view.callResult } : {})
        }
      : undefined;
  const pending = hasPendingApproval(item.payload);
  const statusLabel = pending ? interfaceCopy('等待确认') : (clock?.status ?? view.statusLabel);
  const activity = view.activity;
  const errorText = summaryOnly
    ? (view.publicFailure ??
      (view.error == null
        ? undefined
        : (toolFailureText(view.error, view.failureCode) ?? view.activity?.result)))
    : view.error == null
      ? undefined
      : formatCallValue(view.error);
  const outputText = clock
    ? (clock.note ?? clock.status)
    : (activity?.result ?? (view.hasOutput ? callOutputText(view.output) : undefined));
  const inputFields = record(view.input);
  const command =
    !summaryOnly && view.category === 'command'
      ? (inputFields?.command ?? inputFields?.cmd ?? inputFields?.script)
      : undefined;
  // A command names itself on its row, in the conversation as in the relation view.
  const commandText =
    view.category === 'command'
      ? (inputFields?.command ?? inputFields?.cmd ?? inputFields?.script)
      : undefined;
  const hasInput =
    view.input !== undefined && (!inputFields || Object.keys(inputFields).length > 0);
  const description =
    activity?.target ??
    activity?.query ??
    localizedAssetField(activity, 'description', i18n.language);
  const inputText = summaryOnly
    ? description || (hasInput ? formatCallValue(view.inputPresentation) : undefined)
    : typeof command === 'string'
      ? command
      : hasInput
        ? formatCallValue(view.inputPresentation)
        : undefined;
  const inputRecord = record(view.inputPresentation);
  const structuredFields =
    view.rowDisplay?.structured &&
    !(summaryOnly && description) &&
    inputRecord &&
    Object.values(inputRecord).every(
      (value) => typeof value === 'string' || typeof value === 'number'
    )
      ? Object.entries(inputRecord)
      : undefined;
  const exceptional = ['failed', 'waiting', 'unknown', 'cancelled'].includes(view.status);
  const operationLabel =
    view.provider && view.label.startsWith(`${view.provider} · `)
      ? view.label.slice(view.provider.length + 3)
      : view.label;
  // A read, change, command or search is named by what it is doing or has done.
  const verb = callVerb(view, i18n.language);
  const title = verb === view.label ? operationLabel : verb;
  const Icon = toolIcon(view.rowDisplay?.category ?? view.category);
  const change = view.changeStat;
  // The provider is named on the row only where the session recorded it as a loaded plugin.
  const source = view.provider ? recordedPlugin(view.provider, descendants) : undefined;
  const detailSource = summaryOnly && category !== 'command' && !source ? view.provider : undefined;
  // What the row names after its verb: the file, or else the command.
  const named =
    subject ?? (!fileTarget && typeof commandText === 'string' ? commandText : undefined);
  // A read, change, command or search acts on something: the file it touched, or else the
  // command or query it ran. That subject follows the verb directly, with no separator.
  const subjectNode = fileTarget ? (
    <ToolFileLink
      file={fileTarget}
      label={subject}
      leading={grouped ? <Icon size={14} aria-hidden /> : undefined}
      hint={fileActivity && view.subject?.startsWith(fileTarget.path) ? view.subject : undefined}
      project={projectFile}
      onInspect={inspectFileInCall}
      onOpenArtifact={onOpenArtifact}
    />
  ) : (
    named
  );
  const plainSuccess = view.status === 'succeeded' && statusLabel === interfaceCopy('已完成');
  const completionSummary =
    file && plainSuccess && view.resultSummary === `${file.name} ${statusLabel}`;
  // What else the call says: what it found, or how it ended.
  const found =
    !clock &&
    !completionSummary &&
    view.resultSummary !== subject &&
    view.resultSummary !== named &&
    view.resultSummary !== errorText
      ? view.resultSummary
      : undefined;
  const failedFile = file && view.status === 'failed';
  const failedFileReason = failedFile && !expanded ? errorText || found : undefined;
  const rowLabel = [
    [title, named].filter(Boolean).join(' '),
    failedFile ? undefined : found,
    statusLabel
  ]
    .filter(Boolean)
    .join(interfaceCopy('，'));
  const rowStatus =
    (file && plainSuccess) ||
    !(exceptional || view.status === 'completed' || view.showsCompletionStatus)
      ? undefined
      : statusLabel;
  const diffCount =
    change && (change.added > 0 || change.removed > 0) ? (
      <span
        className="sess-tool-diff"
        aria-label={
          change.added > 0 && change.removed > 0
            ? interfaceCopy('新增 {{v0}} 行，删除 {{v1}} 行', {
                v0: change.added,
                v1: change.removed
              })
            : change.added > 0
              ? interfaceCopy('新增 {{v0}} 行', { v0: change.added })
              : interfaceCopy('删除 {{v0}} 行', { v0: change.removed })
        }
      >
        {change.added > 0 ? (
          <span className="sess-tool-diff-added" aria-hidden>
            +{change.added}
          </span>
        ) : null}
        {change.removed > 0 ? (
          <span className="sess-tool-diff-removed" aria-hidden>
            −{change.removed}
          </span>
        ) : null}
      </span>
    ) : undefined;
  return (
    <div
      className="sess-dsh sess-tool-call"
      data-status={view.status}
      data-file-result={!!file || undefined}
    >
      <HostToolRow
        providerLink={
          view.provider && (!summaryOnly || source) ? (
            <ToolPluginLink
              name={view.provider}
              identity={view.identity}
              mark={source?.product ? <PluginIdentityIcon product={source.product} /> : undefined}
            />
          ) : undefined
        }
        enterpriseProvided={enterpriseProvided && view.category !== 'model'}
        label={rowLabel}
        title={title}
        hint={failedFile ? undefined : errorText}
        descriptionId={failedFileReason ? failureId : undefined}
        errorSummary={
          failedFile || (view.rowDisplay?.structured && expanded) ? undefined : errorText
        }
        resultTone={clock?.tone === 'warning' ? 'warning' : view.resultTone}
        failed={view.status === 'failed'}
        stopped={view.status === 'cancelled' || view.status === 'waiting'}
        summary={failedFile ? undefined : found}
        category={category}
        permissionNotice={view.permissionNotice}
        running={view.status === 'running'}
        open={expanded}
        onToggle={() => setExpanded(!expanded)}
        status={clock?.status ?? rowStatus}
        grouped={grouped}
        subject={file ? undefined : subjectNode}
        fileLink={
          file ? (
            <ToolFileLink
              file={file}
              onInspect={inspectFileInCall}
              onOpenArtifact={onOpenArtifact}
            />
          ) : undefined
        }
        diffCount={diffCount}
      />
      {failedFileReason ? (
        <p className="sess-tool-file-failure" data-leading={!grouped || undefined} id={failureId}>
          {failedFileReason}
        </p>
      ) : null}
      {callOwner ? <SlotOutlet name="session.call" owner={callOwner} /> : null}
      {!clock && (
        <div hidden={!expanded}>
          <ApprovalResult item={item} items={descendants} />
        </div>
      )}
      {expanded && view.status === 'succeeded' ? (
        payload.tool === 'device.weather.read' ? (
          <DeviceWeather result={view.callResult} />
        ) : (
          <DeviceCodeCopy tool={payload.tool} result={view.callResult} />
        )
      ) : null}
      {expanded ? (
        <div className={css.bodyWrap}>
          {record(payload.externalActivity)?.evidence === 'external-agent-reported' ? (
            <p className="sess-notice-item">
              {externalActivityName(payload)} {interfaceCopy('报告的工具活动')}
            </p>
          ) : null}
          {record(payload.externalActivity)?.evidence === 'keeco-observed' ? (
            <p className="sess-notice-item">{interfaceCopy('KeeCo 已观察到的资源操作')}</p>
          ) : null}
          {view.renderPreview ? (
            <div className={`sess-tool-preview ${css.imageBody}`}>
              <SessionAttachment
                key={view.renderPreview.attachmentId}
                attachmentId={view.renderPreview.attachmentId}
                presentation="single-image"
                expectedContent={{
                  contentDigest: view.renderPreview.digest,
                  sizeBytes: view.renderPreview.sizeBytes,
                  mediaType: view.renderPreview.mediaType
                }}
              />
              <div className={css.imageMeta}>
                <span>{view.renderPreview.mediaType}</span>
                <span>{formatBytes(view.renderPreview.sizeBytes)}</span>
                {detailSource && (
                  <span>
                    {interfaceCopy('工具来源')} {detailSource}
                  </span>
                )}
              </div>
            </div>
          ) : (
            <ToolBody
              source={detailSource}
              structured={Boolean(
                view.rowDisplay?.structured && (structuredFields?.length || inputText === undefined)
              )}
              input={
                structuredFields?.length ? (
                  <dl className={detailCss.fields}>
                    {structuredFields.map(([label, value]) => (
                      <div className={detailCss.field} key={label}>
                        <dt>{label}</dt>
                        <dd>{String(value)}</dd>
                      </div>
                    ))}
                  </dl>
                ) : inputText === undefined ? null : (
                  <pre>{inputText}</pre>
                )
              }
            >
              {errorText !== undefined ? <ToolResult text={errorText} error /> : null}
              {view.rowDisplay?.facts && (
                <section aria-label={view.rowDisplay.facts.title} className="sess-tool-file-facts">
                  {view.rowDisplay.facts.items.map(({ key, text }) => (
                    <span key={key}>{text}</span>
                  ))}
                </section>
              )}
              {!summaryOnly && view.rowDisplay?.body ? (
                <ToolResult text={view.rowDisplay.body.text} label={view.rowDisplay.body.title} />
              ) : null}
              {outputText !== undefined && outputText !== errorText ? (
                <ToolResult text={outputText} />
              ) : null}
              {inspectFile && (!file || !summaryOnly) && linkedFile?.content !== undefined && (
                <section aria-label={linkedFile.path} className="sess-tool-result">
                  <pre>{linkedFile.content}</pre>
                </section>
              )}
              {view.surfaceActions?.length ? (
                <section aria-label={interfaceCopy('界面操作')}>
                  {view.surfaceActions.map((action, index) => (
                    <StatusNotice as="p" tone="info" key={index} className="sess-tool-empty">
                      {action.label}
                      {action.ttlMs === undefined
                        ? ''
                        : ' ' + interfaceCopy('有效期 {{v0}} 秒', { v0: action.ttlMs / 1000 })}
                    </StatusNotice>
                  ))}
                </section>
              ) : null}
              {!summaryOnly &&
                view.surfaceStreams?.map((jsonl, index) => (
                  <section key={index} aria-label={interfaceCopy('界面内容预览')}>
                    <div inert>
                      <A2uiSurface jsonl={jsonl} onAction={() => undefined} />
                    </div>
                  </section>
                ))}
              {outputText === undefined &&
              errorText === undefined &&
              !view.rowDisplay?.facts &&
              !view.surfaceStreams?.length ? (
                <StatusNotice
                  as="p"
                  tone={
                    pending
                      ? 'info'
                      : view.status === 'succeeded'
                        ? summaryOnly
                          ? 'success'
                          : 'info'
                        : 'info'
                  }
                  className="sess-tool-empty"
                >
                  {pending
                    ? interfaceCopy('等待确认后继续执行')
                    : view.status === 'succeeded'
                      ? interfaceCopy(summaryOnly ? '已完成' : '执行完成，无输出')
                      : statusLabel}
                </StatusNotice>
              ) : null}
              {view.truncated ? (
                <StatusNotice as="p" tone="info" className="sess-tool-empty">
                  {interfaceCopy('部分调用内容已截断，已保存记录可能不完整。')}
                </StatusNotice>
              ) : null}
            </ToolBody>
          )}
          {!summaryOnly && category !== 'command' && !view.rowDisplay?.structured && (
            <div className="sess-tool-attribution">
              <span aria-label={interfaceCopy('调用工具')}>
                {view.identity || interfaceCopy('未记录工具名称')}
              </span>
            </div>
          )}
        </div>
      ) : null}
      {children.length > 0 ? (
        <div
          className="sess-tool-children"
          data-branch={parallel?.has(item.itemId) || undefined}
          aria-label={interfaceCopy('子任务调用')}
        >
          {children.map((child) => (
            <RunTree
              key={child.itemId}
              item={child}
              children={directCallChildren(child.itemId, descendants)}
              descendants={descendants}
              renderInteraction={renderInteraction}
              callExtensions={callExtensions}
              openBrowserResource={openBrowserResource}
              executionRelation={executionRelation}
              parallel={parallel}
              onOpenArtifact={onOpenArtifact}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function CallActivity({
  items,
  descendants,
  onOpenArtifact
}: {
  items: readonly SessionItemView[];
  descendants: readonly SessionItemView[];
  onOpenArtifact?: (resourceId: string, versionRef: string) => void;
}): JSX.Element {
  const parallel = parallelDelegations(descendants);
  return (
    <section className="sess-tool-activity" aria-label={interfaceCopy('执行过程')}>
      {items.map((item) => (
        <RunTree
          key={item.itemId}
          item={item}
          children={directCallChildren(item.itemId, descendants)}
          descendants={descendants}
          parallel={parallel}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
    </section>
  );
}
