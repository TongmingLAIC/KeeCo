import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { PeerSessionCreateResultSchema, peerErrorMessage } from '@keeco/contracts';
import { AgentInputComposer } from '@keeco/components/advanced/AgentInputComposer';
import { StatusNotice } from '@keeco/components/basic';
import { apiCommand, createClientIdempotencyKey } from '@keeco/shared/api';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { createRemoteSessionApi, remoteSessionLink } from '../session/SessionAccess';
import { AcceptedSessionSubmissionError, createSessionSubmission } from '../session/submission';

const draftSchema = z.object({
  text: z.string(),
  commandKey: z.string().min(8).max(200).optional(),
  sessionId: z.uuidv7().optional(),
  deliveredSessionId: z.uuidv7().optional()
});
type Draft = z.infer<typeof draftSchema> & { busy?: boolean; error?: string };
const drafts = new Map<string, Draft>();
const listeners = new Set<() => void>();
const empty: Draft = { text: '' };

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function read(key: string): Draft {
  const cached = drafts.get(key);
  if (cached) return cached;
  let draft = empty;
  try {
    const stored = sessionStorage.getItem(key);
    if (stored) draft = draftSchema.safeParse(JSON.parse(stored)).data ?? empty;
  } catch {
    // Private browsing can disable storage.
  }
  drafts.set(key, draft);
  return draft;
}

function save(key: string, draft: Draft) {
  drafts.set(key, draft);
  try {
    if (draft.text || draft.commandKey || draft.deliveredSessionId)
      sessionStorage.setItem(key, JSON.stringify(draftSchema.parse(draft)));
    else sessionStorage.removeItem(key);
  } catch {
    // The active page can still retry using its in-memory command key.
  }
  listeners.forEach((notify) => notify());
}

const admissionProblem = z.object({ error: z.object({ message: z.string() }) });
const textOnly = {
  suggestions: false,
  extensions: false,
  runtimeModes: false,
  files: false,
  agents: false,
  quickCommands: false,
  permission: false,
  model: false,
  pluginActions: false
};

export function RemoteHomeComposer({
  identity,
  deviceId,
  pairingId,
  label
}: {
  identity: string;
  deviceId: string;
  pairingId: string;
  label: string;
}) {
  const key = 'keeco.peer-home.' + JSON.stringify([identity, deviceId, pairingId]);
  const draft = useSyncExternalStore(subscribe, () => read(key));
  const active = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const client = useQueryClient();
  const sessionReturnTo = location.pathname + location.search;
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (location.state?.newConversation) input.current?.focus({ preventScroll: true });
  }, [location.key, location.state]);

  const target = (sessionId: string) => ({ sessionId, deviceId, pairingId, grantId: pairingId });
  async function send() {
    const previous = read(key);
    const text = previous.text.trim();
    if (!text || previous.busy) return;
    const commandKey = previous.commandKey ?? createClientIdempotencyKey('peer-session');
    const owner = client.getQueryData(queryKeys.auth.me);
    let sessionId = previous.sessionId;
    save(key, { text: previous.text, commandKey, sessionId, busy: true });
    try {
      if (!sessionId) {
        const result = await withRequestDeadline(undefined, 30_000, (signal) =>
          apiCommand(
            '/api/v1/connectors/devices/lan/sessions-create',
            { deviceId, pairingId, commandKey },
            { signal }
          )
        );
        sessionId = PeerSessionCreateResultSchema.parse(result).sessionId;
        save(key, { text: previous.text, commandKey, sessionId, busy: true });
      }
      // A device switch can finish its original send, but an identity switch cannot.
      if (!active.current && (!owner || owner !== client.getQueryData(queryKeys.auth.me))) return;
      const submission = createSessionSubmission(createRemoteSessionApi(target(sessionId)));
      const submissionKey = key + ':' + commandKey;
      let unsentText = '';
      try {
        await submission.sendSessionInput(submissionKey, {
          text,
          sessionId,
          kind: 'advance',
          attachmentVersionIds: []
        });
      } catch (error) {
        if (!(error instanceof AcceptedSessionSubmissionError) || error.sessionId !== sessionId) {
          const code = error instanceof ApiError && apiProblemCode(error);
          const reason =
            error instanceof ApiError && code === 'model_admission_refused'
              ? admissionProblem.safeParse(error.body).data?.error.message
              : code;
          if (
            reason &&
            ['model_unavailable', 'no_default_model', 'model_not_found'].includes(reason)
          )
            throw new Error(
              interfaceCopy('请在「{{name}}」的模型设置中配置可用模型，再重试。', { name: label }),
              { cause: error }
            );
          throw new Error(submission.presentSessionSubmissionError(error), { cause: error });
        }
        if (error.acceptedText !== text) unsentText = previous.text;
        submission.acknowledgeRecoveredSubmission(submissionKey, sessionId);
      }
      void client.invalidateQueries({
        queryKey: ['peer-session-navigation', identity, 'device', deviceId]
      });
      if (active.current && !unsentText) {
        save(key, empty);
        void navigate(remoteSessionLink(target(sessionId)), { state: { sessionReturnTo } });
      } else {
        save(key, { text: unsentText, deliveredSessionId: sessionId });
      }
    } catch (error) {
      const code = error instanceof ApiError && apiProblemCode(error);
      const problem =
        code && code.startsWith('peer_') ? interfaceCopy(peerErrorMessage(code)) : undefined;
      save(key, {
        ...read(key),
        busy: false,
        error:
          sessionId && error instanceof Error
            ? error.message
            : (problem ?? interfaceCopy('未能确认新会话，请检查设备连接后重试。'))
      });
    } finally {
      const current = read(key);
      if (current.busy) save(key, { ...current, busy: false });
    }
  }

  return (
    <div className="mobile-home-composer">
      {draft.deliveredSessionId && (
        <StatusNotice tone="success" role="status">
          <Link
            to={remoteSessionLink(target(draft.deliveredSessionId))}
            state={{ sessionReturnTo }}
            onClick={() => save(key, { text: draft.text })}
          >
            {interfaceCopy('打开已发送的会话')}
          </Link>
        </StatusNotice>
      )}
      <section
        className="os-card os-session-compose"
        aria-label={interfaceCopy('向 {{name}} 发消息', { name: label })}
      >
        <AgentInputComposer
          inputRef={input}
          features={textOnly}
          value={draft.text}
          inputDisabled={Boolean(draft.busy)}
          onValueChange={(text) => save(key, { ...read(key), text, error: '' })}
          onSubmit={send}
          placeholder={interfaceCopy('发送到 {{name}}…', { name: label })}
          submitPending={Boolean(draft.busy)}
          submitDisabled={!draft.text.trim() || Boolean(draft.busy)}
          {...(draft.error
            ? {
                alert: {
                  message: draft.error,
                  actionLabel: interfaceCopy('重试'),
                  onAction: () => void send()
                }
              }
            : {})}
        />
      </section>
    </div>
  );
}
