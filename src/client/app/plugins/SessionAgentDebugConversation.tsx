import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { ContentState } from '@keeco/components/basic';
import { useConnectionRunId, useSessionConnectionRequests } from './sessionConnections';
import { liveRootRunId } from '../session/timelinePresentation';
import { useSessionToolActivity } from '../session/useSessionExtensions';
import { SessionInstallationsContext } from '@keeco/shared/pluginUI/sessionExtensions';
import { useSessionApi, useRemoteSession } from '../session/SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import McpInputRequests from '../genui/McpInputRequests';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useSessionPlugins } from './catalog/useSessionPlugins';
import type { SessionPluginSelection } from '@keeco/contracts';
import { useState, type JSX } from 'react';
import { Link } from 'react-router-dom';
import type { AgentAttachmentView } from '../../shared/api/types';
import { useAuth } from '../../shared/auth';
import { useSessionView } from '../session/useSessionView';
import { useSessionAttachments } from '../session/useSessionAttachments';
import SessionComposerInput from '../session/SessionComposerInput';
import SessionTimeline from '../session/SessionTimeline';
import SubmissionRecovery from '../session/SubmissionRecovery';
import InteractionDock from '../genui/InteractionDock';
import { SessionAttachmentPreview } from '../session/SessionAttachment';
import { openQuestions, orderedItems } from '../session/sessionReducer';
import { turnRuntimeInfo } from '../session/LiveActivity';
import { presentCall } from '../session/callPresentation';
import { pendingApprovals } from '../genui/approvalPresentation';

import '../session/session.css';

import type { SessionAgentDebugConversationProps } from '@keeco/shared/pluginUI/agentDebug';

interface DebugSession {
  sessionId: string | null;
  setSessionId(id: string | null): void;
  scope: string;
  clearIntent(): void;
  capture(text: string): Promise<import('@keeco/contracts').AgentSessionDebugReference>;
  debugHistory: { refetch(): Promise<unknown> };
}
type DebugIntegration = {
  useAgentDebugSession(options: SessionAgentDebugConversationProps, userId?: string): DebugSession;
  DebugConversationShell: import('react').ComponentType<{
    options: SessionAgentDebugConversationProps;
    debug: DebugSession;
    statusLabel: string | undefined;
    busy: boolean;
    onNew(): void;
    onSelect(): void;
    children: import('react').ReactNode;
    evidence: import('react').ReactNode;
  }>;
  DebugDraft: import('react').ComponentType<{
    options: SessionAgentDebugConversationProps;
    busy: boolean;
    items: readonly { kind: string; itemId: string; payload: unknown }[];
    value: string;
  }>;
};
const integration = optionalContribution<DebugIntegration>(
  'session.debug',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.debug.ts',
    { eager: true, import: 'default' }
  )
);

export default function SessionAgentDebugConversation(
  options: SessionAgentDebugConversationProps
): JSX.Element {
  return integration ? (
    <DebugConversation integration={integration} options={options} />
  ) : (
    <ContentState title={interfaceCopy('当前入口不可用。')} />
  );
}

function DebugConversation({
  integration: { useAgentDebugSession, DebugConversationShell, DebugDraft },
  options
}: {
  integration: DebugIntegration;
  options: SessionAgentDebugConversationProps;
}): JSX.Element {
  const {
    agentId,
    agentProfile,
    model,
    unavailableReason,
    onReloadModels,
    inputState,
    showEvidence = false,
    modelRequestsHref
  } = options;
  const sessionApi = useSessionApi();
  const remoteSession = useRemoteSession();
  const { answerSessionQuestions, decideRunApproval } = sessionApi;

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const debug = useAgentDebugSession(options, user?.id);
  const { sessionId, setSessionId, scope, clearIntent } = debug;
  const session = useSessionView(sessionId, { scope, onCreated: setSessionId });
  const current = sessionId && session.state.session?.id === sessionId ? session.state : undefined;
  const enabled = !remoteSession && !!authSubjectId(user) && session.state.connection !== 'revoked';
  const root = current && liveRootRunId(current);
  const connectionRunId = useConnectionRunId(root, current?.items);
  const { installations } = useSessionToolActivity(
    sessionId ?? undefined,
    enabled ? current?.items : undefined,
    root
  );
  const connectionRequests = useSessionConnectionRequests({
    sessionId,
    runId: connectionRunId,
    scopeKey: user ? `${user.tenantId}:${authSubjectId(user) ?? ''}` : undefined,
    enabled,
    api: sessionApi
  });
  const localInput = useState('');
  const [value, setValue] = inputState ?? localInput;
  const [plugins, setPlugins] = useState<SessionPluginSelection[]>([]);
  const sessionPlugins = useSessionPlugins(plugins, setPlugins);
  const [preparing, setPreparing] = useState(false);
  const [error, setError] = useState<string>();
  const [stopPending, setStopPending] = useState(false);
  const [bottomRequest, setBottomRequest] = useState(0);
  const [previewAttachment, setPreviewAttachment] = useState<AgentAttachmentView>();
  const attachmentsApi = useSessionAttachments({
    scope: 'new',
    userId: user?.id,
    scopeKey: sessionId ? `session:${sessionId}` : scope
  });
  const { attachments, handleFiles, removeAttachment, removeMany, submitRefs } = attachmentsApi;
  const items = orderedItems(session.state);
  const mainRunId = session.state.session?.mainRunId;
  const mainRun = mainRunId ? session.state.items[`run:${mainRunId}`] : undefined;
  const runStatus = (mainRun?.payload as { status?: string } | undefined)?.status;
  const statusLabel = session.state.liveRun
    ? '进行中'
    : runStatus === 'succeeded'
      ? '已完成'
      : runStatus === 'failed'
        ? '失败'
        : runStatus === 'canceled' || runStatus === 'cancelled'
          ? '已取消'
          : !sessionId
            ? '尚未开始'
            : undefined;
  const questions = openQuestions(session.state);
  const approvals = pendingApprovals(items);
  const busy = preparing || session.submitting || Boolean(session.state.liveRun);
  const showStart = !sessionId && !session.state.liveRun;
  const submissionKey = user ? `${user.id}:${sessionId ? `session:${sessionId}` : scope}` : null;

  async function submit() {
    const text = value.trim() || sessionPlugins.control.selectionPrompt;
    if (!agentId || !text || busy || unavailableReason) return;
    if (attachments.some((item) => item.state !== 'ready')) {
      setError('请先处理未就绪的附件。');
      return;
    }
    setPreparing(true);
    setError(undefined);
    try {
      const currentPlugins = await sessionPlugins.validate();
      const agentDebug = await debug.capture(text);
      const result = await session.submit({
        text,
        attachments: submitRefs,
        plugins: currentPlugins,
        agentDebug
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      clearIntent();
      removeMany(attachments.map((item) => item.localId));
      setValue((current) => (current.trim() === text ? '' : current));
      setBottomRequest((current) => current + 1);
      void debug.debugHistory.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法启动调试');
    } finally {
      setPreparing(false);
    }
  }

  const conversation = (
    <DebugConversationShell
      options={options}
      debug={debug}
      busy={busy}
      statusLabel={statusLabel}
      onNew={() => setError(undefined)}
      onSelect={() => {
        setError(undefined);
        setValue('');
      }}
      evidence={
        showEvidence ? <DebugEvidence items={items} modelRequestsHref={modelRequestsHref} /> : null
      }
    >
      <section
        className="sess-conversation"
        aria-label={showStart ? interfaceCopy('开始新会话') : undefined}
        data-start={showStart || undefined}
      >
        {showStart ? null : (
          <SessionTimeline
            state={session.state}
            connectionRequests={connectionRequests?.requests}
            draft={!sessionId}
            sessionKey={sessionId ?? scope}
            agentProfile={agentProfile}
            bottomRequest={bottomRequest}
            onSurfaceApplied={session.refresh}
            hasOlder={session.hasOlder}
            loadingOlder={session.loadingOlder}
            olderHistoryFailed={session.olderHistoryFailed}
            onLoadOlder={session.loadOlder}
          />
        )}
        <div className="sess-composer-wrap">
          <div className="sess-composer">
            <DebugDraft options={options} busy={busy} items={items} value={value} />
            <SubmissionRecovery
              submissionKey={submissionKey}
              currentSessionId={sessionId}
              busy={busy}
              embedded
              onAccepted={(id, text) => {
                setError(undefined);
                setSessionId(id);
                setValue((current) => (current === text ? '' : current));
                clearIntent();
              }}
            />
            {busy && session.state.session?.mainRunId ? (
              <McpInputRequests
                key={session.state.session.mainRunId}
                runId={session.state.session.mainRunId}
                sessionId={session.state.session.id}
              />
            ) : null}
            {connectionRequests?.error && (
              <ContentState
                tone="error"
                title={connectionRequests.error}
                actions={
                  <ControlButton type="primary" onClick={() => void connectionRequests.refresh()}>
                    {interfaceCopy('重试')}
                  </ControlButton>
                }
              />
            )}
            <InteractionDock
              connections={connectionRequests?.requests}
              onDecideConnection={connectionRequests?.respond}
              questions={questions}
              approvals={approvals}
              onAnswer={async (answers) => {
                const payload = answers.map(({ item, answer }) => ({
                  questionId: (item.payload as { questionId?: string } | null)?.questionId,
                  answer
                }));
                if (!sessionId || payload.some((a) => !a.questionId))
                  throw new Error('问题已失效，请刷新后重试。');
                await answerSessionQuestions(
                  sessionId,
                  payload as { questionId: string; answer: string }[]
                );
                await session.refresh();
              }}
              onDecideApproval={async (request, decision, offerDigest) => {
                try {
                  await decideRunApproval(request.runId, request.callId, {
                    requestDigest: request.requestDigest,
                    decision,
                    offerDigest
                  });
                } finally {
                  await session.refresh();
                }
              }}
            />
            <SessionComposerInput
              clientScope={sessionId ?? scope}
              alert={
                unavailableReason || error || session.controlError
                  ? {
                      message: interfaceCopy(
                        unavailableReason || error || session.controlError || ''
                      ),
                      actionLabel: onReloadModels
                        ? interfaceCopy('重新读取模型')
                        : error
                          ? interfaceCopy('重试')
                          : undefined,
                      onAction: onReloadModels
                        ? onReloadModels
                        : error
                          ? () => void submit()
                          : undefined,
                      onDismiss: error ? () => setError(undefined) : undefined
                    }
                  : undefined
              }
              value={value}
              onValueChange={setValue}
              pluginControl={sessionPlugins.control}
              onSubmit={submit}
              submitPending={busy}
              placeholder={interfaceCopy('输入消息，调试当前草稿…')}
              inputDisabled={!agentId}
              submitDisabled={Boolean(unavailableReason)}
              onFilesSelected={handleFiles}
              attachments={attachments}
              onAttachmentPreview={setPreviewAttachment}
              onAttachmentRemove={removeAttachment}
              models={model ? [model] : []}
              modelId={model?.modelCatalogId ?? model?.modelId}
              modelReadOnly
              features={{
                agents: false,
                model: Boolean(model),
                files: true,
                extensions: true,
                runtimeModes: false,
                permission: false,
                suggestions: false,
                pluginActions: false
              }}
              execution={{
                busy,
                stop: {
                  visible: true,
                  disabled: preparing || session.submitting || !session.state.liveRun,
                  pending: stopPending,
                  pendingLabel: interfaceCopy('正在停止'),
                  onAction: () => {
                    if (stopPending) return;
                    setStopPending(true);
                    void Promise.resolve(session.stop()).finally(() => setStopPending(false));
                  }
                }
              }}
            />
            {previewAttachment ? (
              <SessionAttachmentPreview
                purpose="input"
                attachment={previewAttachment}
                onClose={() => setPreviewAttachment(undefined)}
              />
            ) : null}
          </div>
        </div>
      </section>
    </DebugConversationShell>
  );
  return (
    <SessionInstallationsContext.Provider value={installations}>
      {conversation}
    </SessionInstallationsContext.Provider>
  );
}

function DebugEvidence({
  items,
  modelRequestsHref
}: {
  items: ReturnType<typeof orderedItems>;
  modelRequestsHref?: string;
}) {
  const runIds = items.flatMap((item) => {
    if (item.kind !== 'call') return [];
    const runId = (item.payload as { runId?: unknown } | null)?.runId;
    return typeof runId === 'string' ? [runId] : [];
  });
  const usage = turnRuntimeInfo(items, runIds);
  const calls = items.filter((item) => item.kind === 'call');
  const modelRequests = calls.filter(
    (item) => presentCall(item.payload).category === 'model'
  ).length;
  const toolSteps = calls.length - modelRequests;
  return (
    <aside className="agent-console-evidence" aria-label="输入输出">
      <h2>输入输出</h2>
      <p>模型请求 {modelRequests}</p>
      <p>
        Token 输入 {usage.inputTokens === undefined ? '尚未记录' : usage.inputTokens} · 输出{' '}
        {usage.outputTokens === undefined ? '尚未记录' : usage.outputTokens}
      </p>
      <p>工具步骤 {toolSteps}</p>
      {modelRequestsHref ? <Link to={modelRequestsHref}>查看模型请求</Link> : null}
    </aside>
  );
}
