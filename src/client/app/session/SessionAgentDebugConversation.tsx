import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { authSubjectId } from '@keeco/shared/auth/subject';
import {
  AgentDraftConversation,
  type DraftEvidence
} from '@keeco/plugins/authoring/client/agentWorkflow/components/AgentDraftConversation';
import { ContentState } from '@keeco/components/basic';
import { useConnectionRunId, useSessionConnectionRequests } from './useSessionConnectionRequests';
import { liveRootRunId } from './timelinePresentation';
import { useSessionToolActivity } from './useSessionExtensions';
import { SessionInstallationsContext } from '@keeco/shared/pluginUI/sessionExtensions';
import { useSessionApi, useRemoteSession } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import McpInputRequests from '../genui/McpInputRequests';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useSessionPlugins } from '../plugins/catalog/useSessionPlugins';
import type { SessionPluginSelection } from '@keeco/contracts';
import { useRef, useState, type JSX } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowLeft, History, MessageSquare } from 'lucide-react';
import type { AgentSessionDebugReference } from '@keeco/contracts';
import { apiCommand, apiGet } from '../../shared/api';
import type { AgentAttachmentView } from '../../shared/api/types';
import { useAuth } from '../../shared/auth';
import { queryKeys } from '../../shared/hooks/queryKeys';
import { useSessionView } from './useSessionView';
import { useSessionAttachments } from './useSessionAttachments';
import SessionComposerInput from './SessionComposerInput';
import SessionTimeline from './SessionTimeline';
import SubmissionRecovery from './SubmissionRecovery';
import InteractionDock from '../genui/InteractionDock';
import { SessionAttachmentPreview } from './SessionAttachment';
import { openQuestions, orderedItems } from './sessionReducer';
import { turnRuntimeInfo } from './LiveActivity';
import { presentCall } from './callPresentation';
import { pendingApprovals } from '../genui/approvalPresentation';

import './session.css';

export type { SessionAgentDebugConversationProps } from '@keeco/shared/pluginUI/agentDebug';
import type { SessionAgentDebugConversationProps } from '@keeco/shared/pluginUI/agentDebug';

/** T8 调试历史 view row (GET /api/v1/agents/session-debug-sessions). */
interface DebugSessionHistoryEntry {
  sessionId: string;
  title: string;
  lifecycle: string;
  updatedAt: string;
}

/** Only draft capture differs. Admission, history, events and stop use the real Session chain. */
export default function SessionAgentDebugConversation({
  agentId,
  spec,
  boundWorkflowId,
  agentProfile,
  model,
  unavailableReason,
  onReloadModels,
  draftVersion,
  allowDraftConversation,
  dirty,
  inputState,
  resolvePluginSelections,
  onClose,
  showEvidence = false,
  modelRequestsHref
}: SessionAgentDebugConversationProps): JSX.Element {
  const sessionApi = useSessionApi();
  const remoteSession = useRemoteSession();
  const { answerSessionQuestions, decideRunApproval } = sessionApi;

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { user } = useAuth();
  const storageKey = `keeco:agent-debug-session:${user?.id ?? 'anonymous'}:${agentId ?? 'unsaved'}`;
  const [sessionId, updateSessionId] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const setSessionId = (id: string | null) => {
    updateSessionId(id);
    try {
      if (id) sessionStorage.setItem(storageKey, id);
      else sessionStorage.removeItem(storageKey);
    } catch {
      /* Storage can be unavailable; the active conversation still works. */
    }
  };
  const [generation, setGeneration] = useState(0);
  const scope = `agent-debug:${agentId ?? 'unsaved'}:${generation}`;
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
  const [historyOpen, setHistoryOpen] = useState(false);
  const [previewAttachment, setPreviewAttachment] = useState<AgentAttachmentView>();
  const intent = useRef<{ key: string; reference: AgentSessionDebugReference } | undefined>(
    undefined
  );
  // T8 统一附件组件: the same upload/restore machine as the ordinary composer.
  // Debug drafts are conversation-local — nothing persists across reloads, so
  // there is nothing to restore; the list resets when the conversation itself
  // switches (new debug round or a history pick).
  const attachmentsApi = useSessionAttachments({
    scope: 'new',
    userId: user?.id,
    scopeKey: sessionId ? `session:${sessionId}` : scope
  });
  const { attachments, handleFiles, removeAttachment, removeMany, submitRefs } = attachmentsApi;
  // T8 调试历史: debug sessions are excluded from ordinary listSessions by
  // contract — this endpoint is the only listing surface, owner-scoped.
  const debugHistory = useQuery({
    queryKey: queryKeys.agentLifecycle.debugSessions(agentId ?? 'unsaved'),
    enabled: Boolean(agentId) && Boolean(user) && historyOpen,
    queryFn: () =>
      apiGet<{ sessions: DebugSessionHistoryEntry[] }>('/api/v1/agents/session-debug-sessions', {
        inheritTenantScope: false,
        query: { agentId }
      })
  });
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
  const evidence: DraftEvidence[] = items.flatMap((item) => {
    if (item.kind !== 'user_message' && item.kind !== 'agent_message') return [];
    const text = (item.payload as { text?: unknown } | null)?.text;
    return typeof text === 'string' && text.trim()
      ? [{ key: item.itemId, label: item.kind === 'user_message' ? '调试输入' : '调试输出', text }]
      : [];
  });
  if (value.trim()) evidence.push({ key: 'unsent', label: '未发送的调试问题', text: value.trim() });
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
      const key = JSON.stringify([text, spec, boundWorkflowId]);
      if (intent.current?.key !== key) {
        const pluginSelections = spec.pluginBindings.length
          ? await resolvePluginSelections?.()
          : undefined;
        const reference = await apiCommand<AgentSessionDebugReference>(
          '/api/v1/agents/session-debug-snapshots',
          { agentId, spec, boundWorkflowId, ...(pluginSelections ? { pluginSelections } : {}) }
        );
        intent.current = { key, reference };
      }
      const result = await session.submit({
        text,
        attachments: submitRefs,
        plugins: currentPlugins,
        agentDebug: intent.current.reference
      });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      intent.current = undefined;
      removeMany(attachments.map((item) => item.localId));
      setValue((current) => (current.trim() === text ? '' : current));
      setBottomRequest((current) => current + 1);
      void debugHistory.refetch();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法启动调试');
    } finally {
      setPreparing(false);
    }
  }

  const conversation = (
    <div className="sess-root sess-root--embedded" aria-label={interfaceCopy('调试会话')}>
      {historyOpen ? (
        <aside className="sess-history" aria-label={interfaceCopy('调试历史')}>
          <div className="sess-history-tools">
            <ControlButton
              htmlType="button"
              className="sess-text-button"
              disabled={debugHistory.isFetching}
              onClick={() => void debugHistory.refetch()}
            >
              {interfaceCopy('刷新')}
            </ControlButton>
          </div>
          <div className="sess-history-scroll">
            <section className="sess-history-group">
              <h2>{interfaceCopy('调试会话')}</h2>
              {debugHistory.isLoading ? (
                <ContentState
                  busy
                  title={interfaceCopy('读取中…')}
                  className="sess-history-empty"
                />
              ) : debugHistory.error ? (
                <StatusNotice as="p" tone="error" className="sess-history-empty" role="alert">
                  {interfaceCopy('调试历史读取失败')}
                </StatusNotice>
              ) : !debugHistory.data?.sessions.length ? (
                <StatusNotice as="p" tone="neutral" className="sess-history-empty">
                  {interfaceCopy('暂无调试记录')}
                </StatusNotice>
              ) : (
                <ul>
                  {debugHistory.data.sessions.map((entry) => (
                    <li key={entry.sessionId}>
                      <ControlButton
                        htmlType="button"
                        className="sess-history-entry"
                        aria-current={entry.sessionId === sessionId ? 'page' : undefined}
                        title={entry.title || interfaceCopy('未命名调试')}
                        onClick={() => {
                          if (entry.sessionId === sessionId) return;
                          setSessionId(entry.sessionId);
                          intent.current = undefined;
                          setError(undefined);
                          setValue('');
                        }}
                      >
                        <MessageSquare size={14} aria-hidden />
                        <span>{entry.title || interfaceCopy('未命名调试')}</span>
                        <small>
                          {new Date(entry.updatedAt).toLocaleDateString(interfaceLocale())}
                        </small>
                      </ControlButton>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </aside>
      ) : null}
      <div className="sess-debug-column">
        <header className="sess-header">
          {onClose ? (
            <ControlButton
              htmlType="button"
              className="sess-icon-button"
              aria-label={interfaceCopy('返回配置')}
              onClick={onClose}
            >
              <ArrowLeft size={17} />
            </ControlButton>
          ) : null}
          <div className="sess-header-main">
            <h1>
              {agentProfile.name} · {interfaceCopy('调试')}
            </h1>
            <span className="sess-status">
              {[
                draftVersion
                  ? interfaceCopy('草稿修订 {{v0}}', { v0: draftVersion })
                  : interfaceCopy('当前草稿'),
                model?.displayName || model?.modelId,
                statusLabel
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          <ControlButton
            htmlType="button"
            className="sess-icon-button"
            aria-label={historyOpen ? interfaceCopy('收起调试历史') : interfaceCopy('查看调试历史')}
            aria-pressed={historyOpen}
            disabled={!agentId}
            onClick={() => setHistoryOpen((current) => !current)}
          >
            <History size={17} />
          </ControlButton>
          <ControlButton
            variant="outlined"
            htmlType="button"
            className="sess-text-button"
            disabled={busy || !sessionId}
            onClick={() => {
              setSessionId(null);
              setGeneration((current) => current + 1);
              intent.current = undefined;
              setError(undefined);
            }}
          >
            {interfaceCopy('新建调试')}
          </ControlButton>
        </header>
        <section
          className="sess-conversation"
          aria-label={showStart ? interfaceCopy('开始新会话') : undefined}
          data-start={showStart || undefined}
        >
          {showStart ? null : (
            <SessionTimeline
              state={session.state}
              connectionRequests={connectionRequests.requests}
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
              {allowDraftConversation && agentId && draftVersion ? (
                <AgentDraftConversation
                  agentId={agentId}
                  agentName={agentProfile.name}
                  version={draftVersion}
                  prompt={spec.instructions.system}
                  evidence={evidence}
                  dirty={Boolean(dirty || busy)}
                />
              ) : null}
              <SubmissionRecovery
                submissionKey={submissionKey}
                busy={busy}
                embedded
                onAccepted={(id, text) => {
                  setSessionId(id);
                  setValue((current) => (current === text ? '' : current));
                  intent.current = undefined;
                }}
              />
              {busy && session.state.session?.mainRunId ? (
                <McpInputRequests
                  key={session.state.session.mainRunId}
                  runId={session.state.session.mainRunId}
                  sessionId={session.state.session.id}
                />
              ) : null}
              {connectionRequests.error && (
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
                connections={connectionRequests.requests}
                onDecideConnection={connectionRequests.respond}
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
        <p className="agent-console-note">
          调试会真实调用模型与工具并产生用量；写入操作仍需相应授权。
        </p>
      </div>
      {showEvidence ? <DebugEvidence items={items} modelRequestsHref={modelRequestsHref} /> : null}
    </div>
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
