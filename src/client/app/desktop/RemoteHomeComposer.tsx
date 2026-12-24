import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import {
  PeerSessionCreateResultSchema,
  peerErrorMessage,
  type PeerSessionComposer
} from '@keeco/contracts';
import { AgentInputComposer } from '@keeco/components/advanced/AgentInputComposer';
import { MobileHomeComposerContext } from '@keeco/components/mobile/MobileHomeComposerContext';
import { MobileAttachmentError } from '@keeco/components/mobile/MobileComposerAttachments';
import { StatusNotice } from '@keeco/components/basic';
import { apiCommand, createClientIdempotencyKey } from '@keeco/shared/api';
import { ApiError, apiProblemCode } from '@keeco/shared/api/errors';
import {
  isAccountMeResponse,
  type AgentAttachmentView,
  type MeResponse
} from '@keeco/shared/api/types';
import { withRequestDeadline } from '@keeco/shared/api/requestDeadline';
import { queryKeys } from '@keeco/shared/hooks/queryKeys';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  createRemoteSessionApi,
  remoteSessionKey,
  remoteSessionLink
} from '../session/SessionAccess';
import type { SessionComposerSurface } from '../session/SessionComposerAdapter';
import { createRemoteSessionAttachments } from '../plugins/sessionTransport';
import { loadSessionAttachmentRefs, saveSessionAttachmentRefs } from '../session/sessionDraft';
import { useSessionAttachments } from '../session/useSessionAttachments';
import { useMobileMediaPicker } from '../session/useMobileMediaPicker';
import { peerDirectory } from '../plugins/sessionPeers';
import { FilePreviewDialog } from '../workspace/FilePreviewDialog';
import { AcceptedSessionSubmissionError, createSessionSubmission } from '../session/submission';

const draftSchema = z.object({
  text: z.string(),
  commandKey: z.string().min(8).max(200).optional(),
  sessionId: z.uuidv7().optional(),
  deliveredSessionId: z.uuidv7().optional()
});
type Draft = z.infer<typeof draftSchema> & { busy?: boolean; error?: string; uploading?: number };
const drafts = new Map<string, Draft>();
const creating = new Map<string, Promise<string>>();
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
interface RemoteHomeComposerProps {
  identity: string;
  deviceId: string;
  pairingId: string;
  label: string;
  composer?: PeerSessionComposer | undefined;
  projectId?: string | undefined;
  projectName?: string | undefined;
  welcome?:
    | ((surface: Pick<SessionComposerSurface, 'ready' | 'value' | 'preparePrompt'>) => ReactNode)
    | undefined;
}

export function RemoteHomeComposer(props: RemoteHomeComposerProps) {
  if (!peerDirectory) return null;
  const { identity, deviceId, pairingId, projectId } = props;
  const scope = [identity, deviceId, pairingId];
  if (projectId) scope.push(projectId);
  const draftKey = 'keeco.peer-home.' + JSON.stringify(scope);
  return (
    <RemoteDraft
      useRemoteComposerOptions={peerDirectory.useRemoteComposerOptions}
      key={draftKey}
      {...props}
      draftKey={draftKey}
    />
  );
}

function RemoteDraft({
  useRemoteComposerOptions,
  identity,
  deviceId,
  pairingId,
  label,
  composer,
  projectId,
  projectName,
  welcome,
  draftKey: key
}: RemoteHomeComposerProps & {
  useRemoteComposerOptions: NonNullable<typeof peerDirectory>['useRemoteComposerOptions'];
  draftKey: string;
}) {
  const draft = useSyncExternalStore(subscribe, () => read(key));
  const options = useRemoteComposerOptions(key, composer, Boolean(draft.busy));
  const destination = projectId ? label + ' · ' + (projectName || projectId) : label;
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

  const target = useCallback(
    (sessionId: string) => ({ sessionId, deviceId, pairingId, grantId: pairingId }),
    [deviceId, pairingId]
  );
  const commandKey = useMemo(
    () => draft.commandKey ?? createClientIdempotencyKey('peer-session'),
    [draft.commandKey]
  );
  const sameOwner = useCallback(() => {
    const me = client.getQueryData<MeResponse>(queryKeys.auth.me);
    return (isAccountMeResponse(me) ? me.accountId : me?.ownerId) === identity;
  }, [client, identity]);
  const ensureSession = useCallback(async () => {
    const previous = read(key);
    if (!sameOwner() || (previous.commandKey && previous.commandKey !== commandKey))
      throw new Error(interfaceCopy('登录已失效，请重新登录后发送。'));
    if (previous.sessionId) return previous.sessionId;
    const pending = creating.get(key);
    if (pending) return pending;
    save(key, { ...previous, commandKey });
    const creation = withRequestDeadline(undefined, 30_000, (signal) =>
      apiCommand(
        '/api/v1/connectors/devices/lan/sessions-create',
        { deviceId, pairingId, commandKey, ...(projectId ? { projectId } : {}) },
        { signal }
      )
    ).then((result) => {
      const { sessionId } = PeerSessionCreateResultSchema.parse(result);
      save(key, { ...read(key), sessionId });
      return sessionId;
    });
    creating.set(key, creation);
    try {
      return await creation;
    } finally {
      creating.delete(key);
    }
  }, [commandKey, deviceId, key, pairingId, projectId, sameOwner]);

  const allowFiles = composer?.attachments === true;
  const attachmentPermission = useRef(allowFiles);
  useLayoutEffect(() => {
    attachmentPermission.current = allowFiles;
  }, [allowFiles]);
  const scope = `session:${key}:${commandKey}` as const;
  const transport = useMemo(() => {
    const remote = (sessionId?: string) => {
      if (
        !allowFiles ||
        !attachmentPermission.current ||
        !sessionId ||
        !sameOwner() ||
        read(key).commandKey !== commandKey
      )
        throw new Error(interfaceCopy('此会话尚未授权发送附件。'));
      return createRemoteSessionAttachments(target(sessionId));
    };
    return {
      upload: async (file: File) => remote(await ensureSession()).upload(file),
      importLocal: async (id: string) => remote(await ensureSession()).importLocal(id),
      get: async (id: string) => remote(read(key).sessionId).get(id)
    };
  }, [allowFiles, commandKey, ensureSession, key, sameOwner, target]);
  const files = useSessionAttachments({
    userId: identity,
    scope,
    scopeKey: scope,
    transport,
    restoreRefs: () => loadSessionAttachmentRefs(identity, scope)
  });
  useEffect(() => {
    if (files.restoreSettled && !draft.uploading && sameOwner())
      saveSessionAttachmentRefs(identity, scope, files.uploadedRefs);
  }, [draft.uploading, files.restoreSettled, files.uploadedRefs, identity, sameOwner, scope]);

  async function addFiles(work: () => Promise<void>) {
    const before = read(key);
    if (!allowFiles || !attachmentPermission.current || before.busy || !sameOwner()) return;
    save(key, { ...before, commandKey, uploading: (before.uploading ?? 0) + 1 });
    try {
      await work();
    } finally {
      const current = read(key);
      save(key, { ...current, uploading: Math.max(0, (current.uploading ?? 1) - 1) });
    }
  }
  const media = useMobileMediaPicker(
    async (id) => {
      if (!sameOwner() || !attachmentPermission.current || read(key).busy)
        throw new Error(interfaceCopy('此会话尚未授权发送附件。'));
      await addFiles(() => files.importAttachment(id));
    },
    !allowFiles || Boolean(draft.busy) || !files.restoreSettled,
    scope,
    (text) => {
      if (!sameOwner()) return;
      const current = read(key);
      save(key, { ...current, text: current.text.trim() ? current.text + '\n' + text : text });
    },
    { owner: identity, remote: true }
  );
  const [preview, setPreview] = useState<AgentAttachmentView>();
  const previewSource = useMemo(() => {
    if (!allowFiles || !preview || !draft.sessionId || !sameOwner()) return;
    const remote = createRemoteSessionAttachments(target(draft.sessionId));
    return {
      read: (signal: AbortSignal) => remote.readBlob(preview.id, signal),
      download: (signal?: AbortSignal) => remote.download(preview.id, preview.name, signal)
    };
  }, [allowFiles, preview, draft.sessionId, sameOwner, target]);
  const blocked =
    options.invalid ||
    media.busy ||
    Boolean(media.error) ||
    !files.restoreSettled ||
    Boolean(draft.uploading) ||
    files.attachments.some((item) => !allowFiles || item.state !== 'ready' || !item.attachment);

  async function send() {
    const previous = read(key);
    const text = previous.text.trim();
    if (!text || previous.busy || previous.uploading || blocked || !sameOwner()) return;
    if (text.length > 16000) {
      save(key, {
        ...previous,
        error: interfaceCopy('远程消息最多支持 16000 个字符，请分段发送。草稿已保留。')
      });
      return;
    }
    let sessionId = previous.sessionId;
    save(key, { text: previous.text, commandKey, sessionId, busy: true });
    try {
      sessionId = await ensureSession();
      // A device switch can finish its original send, but an identity switch cannot.
      if (!sameOwner()) return;
      const api = createRemoteSessionApi(target(sessionId));
      const authorized = () => {
        if (!sameOwner()) throw new ApiError(401, interfaceCopy('登录已失效，请重新登录后发送。'));
        if (files.submitRefs.length && !attachmentPermission.current)
          throw new Error(interfaceCopy('此会话尚未授权发送附件。'));
        return api;
      };
      let submitted = false;
      const submission = createSessionSubmission({
        createSessionDraft: (input) => authorized().createSessionDraft(input),
        getSessionSubmissionStatus: (token) => authorized().getSessionSubmissionStatus(token),
        submitSessionInput: (input) => {
          const session = authorized();
          submitted = true;
          return session.submitSessionInput(input);
        }
      });
      const submissionKey = key + ':' + commandKey;
      let recovered = false;
      try {
        await submission.sendSessionInput(submissionKey, {
          text,
          sessionId,
          kind: 'advance',
          attachmentVersionIds: files.submitRefs.map((ref) => ref.fileId),
          ...options.input
        });
      } catch (error) {
        if (!(error instanceof AcceptedSessionSubmissionError) || error.sessionId !== sessionId) {
          const code = error instanceof ApiError && apiProblemCode(error);
          const reason =
            error instanceof ApiError && code === 'model_admission_refused'
              ? admissionProblem.safeParse(error.body).data?.error.message
              : code;
          if (
            !composer?.models.length &&
            reason &&
            ['model_unavailable', 'no_default_model', 'model_not_found'].includes(reason)
          )
            throw new Error(
              interfaceCopy('请在「{{name}}」的模型设置中配置可用模型，再重试。', { name: label }),
              { cause: error }
            );
          throw new Error(submission.presentSessionSubmissionError(error), { cause: error });
        }
        // Recovery before a submit confirms the previous draft, even for an attachment-only edit.
        recovered = !submitted || error.acceptedText !== text;
        submission.acknowledgeRecoveredSubmission(submissionKey, sessionId);
      }
      void client.invalidateQueries({
        queryKey: ['peer-session-navigation', identity, 'device', deviceId]
      });
      if (recovered) {
        save(key, { ...previous, commandKey, sessionId, deliveredSessionId: sessionId });
        return;
      }
      if (sameOwner()) options.continueInSession(identity, remoteSessionKey(target(sessionId)));
      saveSessionAttachmentRefs(identity, scope, []);
      if (active.current && sameOwner()) {
        save(key, empty);
        void navigate(remoteSessionLink(target(sessionId)), { state: { sessionReturnTo } });
      } else {
        save(key, { text: '', deliveredSessionId: sessionId });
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

  const intro = welcome?.({
    ready: !draft.busy,
    value: draft.text,
    preparePrompt(text, keepExisting) {
      const current = read(key);
      if (!active.current || current.busy || !sameOwner()) return;
      if (!keepExisting || !current.text.trim()) save(key, { ...current, text, error: '' });
      input.current?.focus({ preventScroll: true });
    }
  });
  const editor = (
    <div className="mobile-home-composer">
      {draft.deliveredSessionId && (
        <StatusNotice tone="success" role="status">
          <Link
            to={remoteSessionLink(target(draft.deliveredSessionId))}
            state={{ sessionReturnTo }}
            onClick={() => save(key, { ...draft, deliveredSessionId: undefined })}
          >
            {interfaceCopy('打开已发送的会话')}
          </Link>
        </StatusNotice>
      )}
      <section
        className="sess-composer"
        aria-label={interfaceCopy('向 {{name}} 发消息', { name: destination })}
      >
        {media.error && (
          <MobileAttachmentError
            message={media.error}
            resumeImport={media.unfinished}
            onRetry={media.retry}
            onImportCopy={media.importCopy}
            onRemove={media.dismiss}
          />
        )}
        {!allowFiles && files.attachments.length > 0 && (
          <StatusNotice tone="warning">{interfaceCopy('此会话尚未授权发送附件。')}</StatusNotice>
        )}
        <MobileHomeComposerContext value="home">
          <AgentInputComposer
            {...options.props}
            actionLayout="single"
            inputRef={input}
            features={{
              suggestions: false,
              extensions: Boolean(composer),
              runtimeModes: false,
              files: allowFiles,
              agents: false,
              quickCommands: false,
              permission: false,
              model: Boolean(composer),
              pluginActions: true
            }}
            attachments={files.attachments}
            onAttachmentRemove={draft.busy ? undefined : files.removeAttachment}
            onAttachmentPreview={allowFiles ? setPreview : undefined}
            nativeCapture={allowFiles ? media.nativeCapture : undefined}
            incomingShare={allowFiles ? media.incomingShare : undefined}
            onSelectPhotos={allowFiles ? media.selectPhotos : undefined}
            onSelectFiles={allowFiles ? media.selectFile : undefined}
            attachmentPickerBusy={media.busy}
            onFilesSelected={
              allowFiles && !media.unfinished
                ? (selected) => addFiles(() => files.handleFiles(selected))
                : undefined
            }
            value={draft.text}
            inputDisabled={Boolean(draft.busy)}
            onValueChange={(text) => save(key, { ...read(key), text, error: '' })}
            onSubmit={send}
            placeholder={interfaceCopy('发送到 {{name}}…', { name: destination })}
            submitPending={Boolean(draft.busy)}
            submitDisabled={!draft.text.trim() || Boolean(draft.busy) || blocked}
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
        </MobileHomeComposerContext>
        {preview && previewSource && (
          <FilePreviewDialog
            purpose="input"
            entry={{ ...preview, kind: 'attachment', version: null, updatedAt: '' }}
            source={previewSource}
            onClose={() => setPreview(undefined)}
            registerCloseGuard={() => {}}
          />
        )}
      </section>
    </div>
  );
  return (
    <>
      {intro}
      {editor}
    </>
  );
}
