import '../session/sessionPanels.css';
import { useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, History, MessageSquare } from 'lucide-react';
import type { AgentSessionDebugReference } from '@keeco/contracts';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { ContentState } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { apiCommand, apiGet } from '@keeco/shared/api';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import type { SessionAgentDebugConversationProps } from '@keeco/shared/pluginUI/agentDebug';
import { AgentDraftConversation, type DraftEvidence } from './components/AgentDraftConversation';

interface DebugSessionHistoryEntry {
  sessionId: string;
  title: string;
  lifecycle: string;
  updatedAt: string;
}

export function useAgentDebugSession(
  { agentId, spec, boundWorkflowId, resolvePluginSelections }: SessionAgentDebugConversationProps,
  userId: string | undefined
) {
  const storageKey = `keeco:agent-debug-session:${userId ?? 'anonymous'}:${agentId ?? 'unsaved'}`;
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
  const [historyOpen, setHistoryOpen] = useState(false);
  const intent = useRef<{ key: string; reference: AgentSessionDebugReference } | undefined>(
    undefined
  );
  const debugHistory = useQuery({
    queryKey: queryKeys.agentLifecycle.debugSessions(agentId ?? 'unsaved'),
    enabled: Boolean(agentId) && Boolean(userId) && historyOpen,
    queryFn: () =>
      apiGet<{ sessions: DebugSessionHistoryEntry[] }>('/api/v1/agents/session-debug-sessions', {
        inheritTenantScope: false,
        query: { agentId }
      })
  });

  async function capture(text: string) {
    const key = JSON.stringify([agentId, text, spec, boundWorkflowId]);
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

    return intent.current.reference;
  }

  function clearIntent() {
    intent.current = undefined;
  }
  return {
    sessionId,
    setSessionId,
    setGeneration,
    scope,
    historyOpen,
    setHistoryOpen,
    debugHistory,
    capture,
    clearIntent
  };
}

export function DebugDraft({
  options: { allowDraftConversation, agentId, draftVersion, agentProfile, spec, dirty },
  busy,
  items,
  value
}: {
  options: SessionAgentDebugConversationProps;
  busy: boolean;
  items: readonly { kind: string; itemId: string; payload: unknown }[];
  value: string;
}) {
  if (!allowDraftConversation || !agentId || !draftVersion) return null;
  const evidence: DraftEvidence[] = items.flatMap((item) => {
    if (item.kind !== 'user_message' && item.kind !== 'agent_message') return [];
    const text = (item.payload as { text?: unknown } | null)?.text;
    return typeof text === 'string' && text.trim()
      ? [{ key: item.itemId, label: item.kind === 'user_message' ? '调试输入' : '调试输出', text }]
      : [];
  });
  if (value.trim()) evidence.push({ key: 'unsent', label: '未发送的调试问题', text: value.trim() });

  return (
    <AgentDraftConversation
      agentId={agentId}
      agentName={agentProfile.name}
      version={draftVersion}
      prompt={spec.instructions.system}
      evidence={evidence}
      dirty={Boolean(dirty || busy)}
    />
  );
}

export function DebugConversationShell({
  options: { agentId, agentProfile, draftVersion, model, onClose },
  debug: {
    sessionId,
    setSessionId,
    setGeneration,
    historyOpen,
    setHistoryOpen,
    debugHistory,
    clearIntent
  },
  statusLabel,
  busy,
  onNew,
  onSelect,
  children,
  evidence
}: {
  options: SessionAgentDebugConversationProps;
  debug: ReturnType<typeof useAgentDebugSession>;
  statusLabel: string | undefined;
  busy: boolean;
  onNew(): void;
  onSelect(): void;
  children: ReactNode;
  evidence: ReactNode;
}) {
  return (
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
                          clearIntent();
                          onSelect();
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
              clearIntent();
              onNew();
            }}
          >
            {interfaceCopy('新建调试')}
          </ControlButton>
        </header>
        {children}
        <p className="agent-console-note">
          调试会真实调用模型与工具并产生用量；写入操作仍需相应授权。
        </p>
      </div>
      {evidence}
    </div>
  );
}
