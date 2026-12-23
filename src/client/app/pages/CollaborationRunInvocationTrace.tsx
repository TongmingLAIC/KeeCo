import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  Check,
  ChevronRight,
  CircleAlert,
  Clock3,
  Eye,
  GitFork,
  LoaderCircle,
  Play,
  RefreshCw,
  Search
} from 'lucide-react';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { useMemo, type ReactNode } from 'react';
import type { CollaborationRunActivityView, CollaborationRunView } from '@keeco/shared/api';
import { useOpenSessionDocument } from '@keeco/shared/pluginUI/sessionDocuments';
import {
  buildCollaborationProcessStream,
  collectKnownArtifacts,
  invocationAction,
  type InvocationActionView,
  type InvocationFamily
} from './collaborationInvocationGroups';
import {
  activityDurationText,
  collectCollaborationRunInvocationItems,
  type CollaborationRunInvocationItem
} from './collaborationRunActivityItems';
import { CollaborationActivityProgress } from './CollaborationActivityProgress';
import './CollaborationRunInvocationTrace.css';
import {
  invocationDetails,
  InvocationDetails,
  InvocationObservers,
  type InvocationRows
} from '../plugins/invocations';

export function CollaborationRunInvocationTrace({
  run,
  stepId,
  turn,
  running,
  items
}: {
  run?: CollaborationRunView;
  stepId?: string;
  turn?: number;
  running: boolean;
  items?: CollaborationRunInvocationItem[];
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const collected = useMemo(
    () => items ?? collectCollaborationRunInvocationItems(run, stepId, turn),
    [items, run, stepId, turn]
  );
  const known = useMemo(
    () =>
      collectKnownArtifacts(run ? collectCollaborationRunInvocationItems(run, stepId) : collected),
    [run, stepId, collected]
  );
  const entries = useMemo(() => buildCollaborationProcessStream(undefined, collected), [collected]);
  const details = invocationDetails(run ? collectCollaborationRunInvocationItems(run) : collected);
  if (!collected.length) return null;
  return (
    <div
      className="agent-invocation-trace"
      role="group"
      aria-label={interfaceCopy('调用过程')}
      data-surface="trace"
    >
      <ol className="collaboration-call-sequence">
        {entries.map((entry) => {
          if (entry.kind === 'reasoning' || entry.kind === 'message') return null;
          if (entry.kind === 'workflow') {
            return <WorkflowRow key={entry.item.id} item={entry.item} run={run} />;
          }
          if (entry.kind === 'plugin') {
            return (
              <PluginSpan
                key={entry.id}
                name={entry.name}
                calls={entry.calls}
                known={known}
                running={running}
                details={details}
              />
            );
          }
          return (
            <CallRow
              key={entry.item.id}
              item={entry.item}
              known={known}
              running={running}
              details={details.get(entry.item.id) ?? []}
            />
          );
        })}
      </ol>
    </div>
  );
}

function CallRow({
  item,
  known,
  running,
  details,
  as: Wrapper = 'li'
}: {
  item: CollaborationRunInvocationItem;
  details?: InvocationRows;
  known: Map<string, string>;
  running: boolean;
  as?: 'li' | 'div';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const live = running && item.status === 'running';
  const action = invocationAction(item, known);
  return (
    <Wrapper
      className={`collaboration-process-line is-${item.status === 'running' && !live ? 'waiting' : item.status}`}
      data-activity-id={item.id}
      data-family={action.family}
    >
      <ActionLine item={item} action={action} running={live} />
      <InvocationObservers item={item} />
      {details && <InvocationDetails details={details} running={running} />}
      {live ? (
        <CollaborationActivityProgress
          label={interfaceCopy('{{v0}}执行进度', { v0: action.label })}
          completed={item.activity.process?.progress?.completed}
          total={item.activity.process?.progress?.total}
        />
      ) : null}
    </Wrapper>
  );
}

/**
 * A plugin card groups its recorded calls. Opening it preserves each call's
 * identity, outcome and evidence, including failures before a later retry.
 */
export function PluginSpan({
  name,
  calls,
  known,
  running,
  details,
  as: Wrapper = 'li'
}: {
  name: string;
  calls: CollaborationRunInvocationItem[];
  known: Map<string, string>;
  running: boolean;
  details?: ReturnType<typeof invocationDetails>;
  as?: 'li' | 'div';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const live = running && calls.some((call) => call.status === 'running');
  const lastStatus = calls.at(-1)?.status ?? 'pending';
  const status = live ? 'running' : lastStatus === 'running' ? 'waiting' : lastStatus;
  const allDetails = details ?? invocationDetails(calls);
  const outputs = calls.flatMap((call) => allDetails.get(call.id) ?? []);
  const callList = (
    <ol
      className="collaboration-plugin-calls"
      aria-label={interfaceCopy('{{v0}} 内的调用', { v0: name })}
    >
      {calls.map((call) => (
        <CallRow key={call.id} item={call} known={known} running={running} />
      ))}
    </ol>
  );
  const actions = [
    ...new Set(calls.map((call) => invocationAction(call, known).label).filter(Boolean))
  ]
    .slice(0, 3)
    .join(' · ');
  const summary = calls.length > 1 ? `${actions} · ${calls.length} 次调用` : actions;
  return (
    <Wrapper
      className={`collaboration-process-line collaboration-plugin-span${live ? ' is-running' : ''}`}
      data-plugin={name}
      data-family="plugin"
    >
      <Disclosure
        className="collaboration-plugin-disclosure"
        open={live || outputs.length > 0 || undefined}
      >
        <Disclosure.Summary className="collaboration-process-text collaboration-plugin-head collaboration-event-row">
          <span className="collaboration-event-icon" data-family="plugin" aria-hidden>
            <SpectrumIcon name="plugin" size={17} />
          </span>
          <span className="collaboration-event-copy">
            <span className="collaboration-event-title">
              <span className="collaboration-event-kind">{interfaceCopy('插件调用')}</span>
              <span className="collaboration-plugin-verb">{interfaceCopy('使用')}</span>
              <span className="collaboration-plugin-name">{name}</span>
            </span>
            {summary ? <span className="collaboration-event-summary">{summary}</span> : null}
          </span>
          <CollaborationProcessStatus
            status={status}
            label={
              status === 'pending' && calls.at(-1)?.executionEnded
                ? interfaceCopy('未执行')
                : undefined
            }
          />
          <ChevronRight className="collaboration-event-chevron" size={17} aria-hidden />
        </Disclosure.Summary>
        <InvocationDetails details={outputs} running={running} grouped />
        {outputs.length ? (
          <Disclosure className="collaboration-operation-records">
            <Disclosure.Summary>
              <span>{interfaceCopy('操作记录')}</span>
              <ChevronRight size={16} aria-hidden />
            </Disclosure.Summary>
            {callList}
          </Disclosure>
        ) : (
          callList
        )}
      </Disclosure>
    </Wrapper>
  );
}

function WorkflowRow({
  item,
  run
}: {
  item: CollaborationRunInvocationItem;
  run?: CollaborationRunView;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const activity = item.activity;
  const executionId = activity.workflowExecutionId?.trim();
  const title = activity.subject?.trim() || activity.operation?.trim() || activity.kind;
  const state = activity.workflowExecutionStatus || activity.status;
  const live = state === 'running' && run?.status === 'running';
  return (
    <li
      className={`collaboration-process-line collaboration-workflow-span is-${state}${live ? ' is-running' : ''}`}
      data-activity-id={item.id}
      data-workflow-execution-id={executionId}
      data-status={state}
      data-family="workflow"
    >
      <p className="collaboration-process-text collaboration-plugin-head collaboration-event-row">
        <span className="collaboration-event-icon" data-family="workflow" aria-hidden>
          <GitFork size={17} strokeWidth={1.7} />
        </span>
        <span className="collaboration-event-copy">
          <span className="collaboration-event-title">
            <span className="collaboration-plugin-verb collaboration-event-kind">
              {interfaceCopy('工作流调用')}
            </span>
            <span className="collaboration-workflow-name" title={title}>
              {title}
            </span>
          </span>
          {activity.operation && activity.operation.trim() !== title ? (
            <span className="collaboration-event-summary">{activity.operation}</span>
          ) : null}
        </span>
        <CollaborationProcessStatus status={state} />
      </p>
      {live ? (
        <CollaborationActivityProgress label={interfaceCopy('{{v0}}执行进度', { v0: title })} />
      ) : null}
    </li>
  );
}

export function ActionLine({
  item,
  action,
  running
}: {
  item: CollaborationRunInvocationItem;
  action: InvocationActionView;
  running: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const openDocument = useOpenSessionDocument();
  const evidence = invocationEvidence(item.activity);
  const details = item.activity.details ?? [];
  const preview = details[0]?.items[0]?.map((field) => `${field.label}：${field.text}`).join(' · ');
  const duration = activityDurationText(item.activity.startedAt, item.activity.completedAt);
  const file =
    action.documentId && action.artifact
      ? { documentId: action.documentId, name: action.artifact }
      : undefined;
  const process = item.activity.process;
  const line = (
    <p
      className={`collaboration-process-text collaboration-event-row is-call${running ? ' is-running' : ''}`}
    >
      <CallGlyph family={action.family} />
      <span className="collaboration-event-copy">
        <span className="collaboration-event-title">
          <span className="collaboration-event-kind">
            {process?.copyKey.contractId === 'harness.model.v1'
              ? interfaceCopy('模型调用')
              : action.family === 'skill'
                ? interfaceCopy('技能调用')
                : interfaceCopy('工具调用')}
          </span>
          <span className="collaboration-call-verb">{action.verb}</span>
          {file ? (
            <ControlButton
              htmlType="button"
              className="collaboration-call-file"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                openDocument(file);
              }}
            >
              {file.name}
            </ControlButton>
          ) : action.sourceUrl && action.artifact ? (
            <a
              className="collaboration-call-file"
              href={action.sourceUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
            >
              {action.artifact}
            </a>
          ) : action.artifact ? (
            <span className="collaboration-call-file is-static">{action.artifact}</span>
          ) : null}
        </span>
        {preview ||
        (action.outcome && action.outcome !== '未成功' && action.outcome !== '已取消') ? (
          <span className="collaboration-event-summary">
            {preview ? <span className="collaboration-call-preview">{preview}</span> : null}
            {action.outcome && action.outcome !== '未成功' && action.outcome !== '已取消' ? (
              <span className="collaboration-call-outcome">{action.outcome}</span>
            ) : null}
          </span>
        ) : null}
      </span>
      {item.activity.process?.progress ? (
        <span className="collaboration-call-work">
          {item.activity.process.progress.total > 0
            ? `${item.activity.process.progress.completed} / ${item.activity.process.progress.total}`
            : interfaceCopy('已处理 {{v0}}', { v0: item.activity.process.progress.completed })}
        </span>
      ) : null}
      <span className="collaboration-call-meta">
        {duration ? <span className="collaboration-call-duration">{duration}</span> : null}
        <CollaborationProcessStatus
          status={item.status === 'running' && !running ? 'waiting' : item.status}
          label={
            item.status === 'pending' && item.executionEnded ? interfaceCopy('未执行') : undefined
          }
        />
      </span>
      {evidence || details.length ? (
        <ChevronRight className="collaboration-event-chevron" size={15} aria-hidden />
      ) : null}
    </p>
  );
  if (!evidence && !details.length) {
    return (
      <div className={`is-${item.status}`} data-activity-id={item.id}>
        {line}
      </div>
    );
  }
  return (
    <Disclosure className={`is-${item.status} is-expandable`} data-activity-id={item.id}>
      <Disclosure.Summary>{line}</Disclosure.Summary>
      {details.length ? (
        <div
          className="collaboration-call-details"
          aria-label={action.label + interfaceCopy(' 执行详情')}
        >
          {details.map((section, index) => (
            <section key={index}>
              <h4>{section.label}</h4>
              <ol>
                {section.items.map((fields, row) => (
                  <li key={row}>
                    <dl>
                      {fields.map((field, column) => (
                        <div
                          key={column}
                          className={field.text.length > 32 ? 'is-long' : undefined}
                        >
                          <dt>{field.label}</dt>
                          <dd>
                            {field.url ? (
                              <a href={field.url} target="_blank" rel="noreferrer">
                                {field.text}
                              </a>
                            ) : (
                              field.text
                            )}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                ))}
              </ol>
            </section>
          ))}
        </div>
      ) : evidence ? (
        <InvocationEvidence evidence={evidence} title={action.label} />
      ) : null}
    </Disclosure>
  );
}

export function CollaborationProcessStatus({ status, label }: { status: string; label?: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const states: Record<string, { text: string; tone: string }> = {
    pending: { text: '待执行', tone: 'idle' },
    queued: { text: '排队中', tone: 'idle' },
    running: { text: '执行中', tone: 'running' },
    succeeded: { text: '已完成', tone: 'success' },
    completed: { text: '已完成', tone: 'success' },
    returned: { text: '调用已返回', tone: 'success' },
    partial: { text: '部分完成', tone: 'attention' },
    failed: { text: '执行异常', tone: 'error' },
    cancelled: { text: '已取消', tone: 'idle' },
    skipped: { text: '已跳过', tone: 'idle' },
    interrupted: { text: '已中断', tone: 'attention' },
    paused: { text: '已暂停', tone: 'attention' },
    waiting: { text: '等待中', tone: 'attention' },
    waiting_input: { text: '待补充信息', tone: 'attention' },
    waiting_approval: { text: '待批准', tone: 'attention' }
  };
  const state = states[status];
  if (!state) return null;
  const tone = label ? 'attention' : state.tone;
  const Icon =
    tone === 'success'
      ? Check
      : tone === 'running'
        ? LoaderCircle
        : tone === 'error'
          ? CircleAlert
          : Clock3;
  return (
    <span className={`collaboration-event-status is-${tone}`}>
      <Icon size={12} className={tone === 'running' ? 'agent-home-spin' : undefined} aria-hidden />
      {label ?? state.text}
    </span>
  );
}

type InvocationEvidenceValue =
  | { kind: 'text'; text: string }
  | { kind: 'sources'; sources: Array<{ title: string; url: string }> };

function CallGlyph({ family }: { family: InvocationFamily }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const icons: Record<InvocationFamily, ReactNode> = {
    read: <Eye size={14} strokeWidth={1.75} />,
    write: <RefreshCw size={14} strokeWidth={1.75} />,
    search: <Search size={14} strokeWidth={1.75} />,
    skill: <SpectrumIcon name="skill" size={14} />,
    run: <Play size={14} strokeWidth={1.75} />
  };
  return (
    <span
      className="collaboration-call-icon collaboration-event-icon"
      data-family={family}
      aria-hidden
    >
      {icons[family]}
    </span>
  );
}

function InvocationEvidence({
  evidence,
  title
}: {
  evidence: InvocationEvidenceValue;
  title: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (evidence.kind === 'sources') {
    return (
      <ul
        className="collaboration-call-evidence"
        aria-label={interfaceCopy('{{v0}} 返回来源', { v0: title })}
      >
        {evidence.sources.map((source) => (
          <li key={source.url}>
            <a href={source.url} target="_blank" rel="noreferrer">
              {source.title || source.url}
            </a>
          </li>
        ))}
      </ul>
    );
  }
  return (
    <pre
      className="collaboration-call-evidence"
      tabIndex={0}
      aria-label={interfaceCopy('{{v0}} 返回内容', { v0: title })}
    >
      {evidence.text}
    </pre>
  );
}

function invocationEvidence(
  activity: CollaborationRunActivityView
): InvocationEvidenceValue | undefined {
  const sources = invocationSources(activity.output);
  if (sources.length) return { kind: 'sources', sources };
  if (typeof activity.output !== 'string') return undefined;
  const text = activity.output.trim();
  if (!text || isStructuredText(text)) return undefined;
  return { kind: 'text', text: activity.output };
}

function invocationSources(output: unknown): Array<{ title: string; url: string }> {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return [];
  const candidate = output as Record<string, unknown>;
  const values = Array.isArray(candidate.sources)
    ? candidate.sources
    : Array.isArray(candidate.results)
      ? candidate.results
      : [];
  return values.flatMap((source) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
    const record = source as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!/^https?:\/\//iu.test(url)) return [];
    return [{ title: typeof record.title === 'string' ? record.title.trim() : '', url }];
  });
}

function isStructuredText(value: string): boolean {
  if (!value.startsWith('{') && !value.startsWith('[')) return false;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}
