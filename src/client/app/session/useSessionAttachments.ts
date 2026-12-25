/**
 * T8 统一附件组件: the ONE upload/restore state machine shared by the
 * ordinary session composer and the agent debug conversation. Uploads settle
 * through the real agent attachment endpoint before submission; parsing may
 * outlive a reload, so restore re-fetches the real views (never
 * reconstructed ones) and stored refs are only rewritten after the restore
 * settled — an empty pre-restore draft must not delete a stored upload.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  discardUnsentOriginal,
  getAgentAttachment,
  uploadAgentAttachment
} from '@keeco/shared/api';
import { getSessionGeneration } from '../../shared/api/session';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { AgentInputComposerAttachment } from '@keeco/components/advanced';
import type { SessionAttachmentRef } from './types';
import { attachmentReadFailure } from './sessionReadRecovery';
import {
  loadSessionAttachmentRefs,
  saveSessionAttachmentRefs,
  sessionDraftGeneration,
  type SessionDraftScope
} from './sessionDraft';

const localTransport = { upload: uploadAgentAttachment, get: getAgentAttachment };
const parseFailure = () => interfaceCopy('无法解析附件，请检查文件内容或换用支持的格式。');
let localSequence = 0;

export interface UseSessionAttachmentsInput {
  transport?: {
    upload: typeof uploadAgentAttachment;
    get: typeof getAgentAttachment;
    importLocal?: typeof getAgentAttachment;
  };
  scope: SessionDraftScope;
  userId?: string;
  /** Restore restarts whenever this key changes (the caller's operation scope). */
  scopeKey: string | number;
  /** Refs to restore, read at restore time (recovery draft beats the stored draft). */
  restoreRefs?: () => SessionAttachmentRef[];
}

export interface UseSessionAttachmentsResult {
  attachments: AgentInputComposerAttachment[];
  handleFiles: (files: File[]) => Promise<void>;
  importAttachment: (id: string, fromCurrentOwner?: boolean) => Promise<void>;
  removeAttachment: (localId: string) => void;
  /** Ready-only refs — the submit payload. */
  submitRefs: SessionAttachmentRef[];
  /** Every uploaded ref regardless of parse state — persistence payload. */
  uploadedRefs: SessionAttachmentRef[];
  /** True once every restored ref re-fetched (or failed honestly). */
  restoreSettled: boolean;
  /** Drop the listed attachments (post-submit cleanup of what was sent). */
  removeMany: (localIds: readonly string[]) => void;
  /** Drop everything (post-submit reset). */
  clear: () => void;
}

export function useSessionAttachments(
  input: UseSessionAttachmentsInput
): UseSessionAttachmentsResult {
  const { scope, userId, scopeKey } = input;
  const transport: NonNullable<UseSessionAttachmentsInput['transport']> =
    input.transport ?? localTransport;
  const [attachments, setAttachments] = useState<AgentInputComposerAttachment[]>([]);
  const [restoreSettled, setRestoreSettled] = useState(false);
  const [settledScope, setSettledScope] = useState<string | number>();
  const [restoreRevision, setRestoreRevision] = useState(0);
  const restoredRefs = useRef(new Map<string, SessionAttachmentRef>());
  const restoreWork = useRef<{ scope: string | number; pending: Set<string> } | undefined>(
    undefined
  );
  const removed = useRef(new Set<string>());
  const draftOriginals = useRef(new Map<string, string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ userId: string; scope: string }>).detail;
      if (detail?.userId === userId && detail.scope === scope)
        setRestoreRevision((value) => value + 1);
    };
    window.addEventListener('keeco-session-attachments-changed', changed);
    return () => window.removeEventListener('keeco-session-attachments-changed', changed);
  }, [userId, scope]);
  // Race guard: a scope switch invalidates in-flight uploads and restores.
  const activeScope = useRef(scopeKey);
  activeScope.current = scopeKey;
  // Latest-ref pattern: the restore effect re-runs on scope changes only,
  // exactly like the composer's original effect — it reads whichever refs
  // the caller would resolve at that moment (recovery draft beats stored).
  const restoreRefsRef = useRef(input.restoreRefs);
  restoreRefsRef.current = input.restoreRefs;

  const handleFiles = useCallback(
    async (files: File[]) => {
      const uploadScope = activeScope.current;
      const ownerGeneration = sessionDraftGeneration(userId);
      const localFiles = files.map((file) => ({
        file,
        localId: 'sess-attachment-' + ++localSequence
      }));
      setAttachments((current) => [
        ...current,
        ...localFiles.map(({ file, localId }) => ({
          localId,
          name: file.name,
          mediaType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          state: 'uploading' as const
        }))
      ]);
      for (const { file, localId } of localFiles) {
        if (removed.current.has(localId) || sessionDraftGeneration(userId) !== ownerGeneration)
          continue;
        const visible = () => mounted.current && activeScope.current === uploadScope;
        try {
          const uploaded = await transport.upload(file);
          if (sessionDraftGeneration(userId) !== ownerGeneration) continue;
          if (transport === localTransport && uploaded.originalFile) {
            if (removed.current.has(localId)) {
              await discardUnsentOriginal(uploaded.id).catch(() => {});
              continue;
            }
            if (visible()) draftOriginals.current.set(localId, uploaded.id);
          }
          if (removed.current.has(localId)) continue;
          const ref = {
            fileId: uploaded.id,
            name: uploaded.name,
            mimeType: uploaded.mediaType,
            sizeBytes: uploaded.sizeBytes
          };
          // Finish an upload against its originating draft even after navigation.
          const prior = loadSessionAttachmentRefs(userId, scope);
          saveSessionAttachmentRefs(userId, scope, [
            ...prior.filter((item) => item.fileId !== ref.fileId),
            ref
          ]);
          if (!visible()) {
            window.dispatchEvent(
              new CustomEvent('keeco-session-attachments-changed', { detail: { userId, scope } })
            );
            continue;
          }
          setAttachments((current) =>
            current.map((item) =>
              item.localId === localId ? { ...item, attachment: uploaded } : item
            )
          );
          let view = uploaded;
          for (
            let attempt = 0;
            view.status === 'pending' && attempt < 12 && visible();
            attempt += 1
          ) {
            await new Promise((resolve) => window.setTimeout(resolve, 1500));
            view = await transport.get(uploaded.id);
          }
          if (!visible()) continue;
          setAttachments((current) =>
            current.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    state: view.status === 'ready' ? 'ready' : 'error',
                    attachment: view,
                    error:
                      view.status === 'ready'
                        ? undefined
                        : view.status === 'failed'
                          ? parseFailure()
                          : '附件尚未解析完成，请稍后重试'
                  }
                : item
            )
          );
        } catch (error) {
          if (visible())
            setAttachments((current) =>
              current.map((item) =>
                item.localId === localId
                  ? {
                      ...item,
                      state: 'error',
                      error: error instanceof Error ? error.message : '添加附件失败'
                    }
                  : item
              )
            );
        }
      }
    },
    [userId, scope, transport]
  );

  const importGeneration = sessionDraftGeneration(userId);
  const importAttachment = useCallback(
    async (id: string, fromCurrentOwner = false) => {
      const originScope = scopeKey;
      const session = getSessionGeneration();
      if (sessionDraftGeneration(userId) !== importGeneration) return;
      const view = await (transport.importLocal && !fromCurrentOwner
        ? transport.importLocal(id)
        : transport.get(id));
      if (session !== getSessionGeneration() || sessionDraftGeneration(userId) !== importGeneration)
        return;
      const ref = {
        fileId: view.id,
        name: view.name,
        mimeType: view.mediaType,
        sizeBytes: view.sizeBytes
      };
      const prior = loadSessionAttachmentRefs(userId, scope);
      saveSessionAttachmentRefs(userId, scope, [
        ...prior.filter((item) => item.fileId !== view.id),
        ref
      ]);
      if (!mounted.current || activeScope.current !== originScope) {
        window.dispatchEvent(
          new CustomEvent('keeco-session-attachments-changed', { detail: { userId, scope } })
        );
        return;
      }
      setAttachments((current) => [
        ...current.filter((item) => item.attachment?.id !== view.id),
        {
          localId: 'sess-attachment-' + ++localSequence,
          name: view.name,
          mediaType: view.mediaType,
          sizeBytes: view.sizeBytes,
          state: view.status === 'ready' ? 'ready' : 'error',
          attachment: view,
          ...(view.status === 'ready'
            ? {}
            : { error: view.status === 'failed' ? parseFailure() : '附件尚未准备好' })
        }
      ]);
    },
    [scope, scopeKey, userId, importGeneration, transport]
  );

  const removeAttachment = useCallback((localId: string) => {
    removed.current.add(localId);
    const original = draftOriginals.current.get(localId);
    if (original) {
      draftOriginals.current.delete(localId);
      // A concurrent submission or another retained reference takes precedence.
      void discardUnsentOriginal(original).catch(() => {});
    }
    const work = restoreWork.current;
    if (work?.scope === activeScope.current && work.pending.delete(localId) && !work.pending.size) {
      setSettledScope(work.scope);
      setRestoreSettled(true);
    }
    setAttachments((current) => current.filter((item) => item.localId !== localId));
  }, []);

  const removeMany = useCallback((localIds: readonly string[]) => {
    if (!localIds.length) return;
    const sent = new Set(localIds);
    for (const id of sent) {
      removed.current.add(id);
      draftOriginals.current.delete(id);
    }
    setAttachments((current) => current.filter((item) => !sent.has(item.localId)));
  }, []);

  const clear = useCallback(() => {
    draftOriginals.current.clear();
    setAttachments([]);
  }, []);

  const submitRefs = useMemo(
    (): SessionAttachmentRef[] =>
      attachments
        .filter(
          (item) => item.state === 'ready' && item.attachment && item.attachment.status !== 'failed'
        )
        .map((item) => ({
          fileId: item.attachment!.id,
          name: item.attachment!.name,
          mimeType: item.attachment!.mediaType,
          sizeBytes: item.attachment!.sizeBytes
        })),
    [attachments]
  );

  const uploadedRefs = useMemo(
    (): SessionAttachmentRef[] =>
      attachments.flatMap((item) =>
        item.attachment
          ? [
              {
                fileId: item.attachment.id,
                name: item.attachment.name,
                mimeType: item.attachment.mediaType,
                sizeBytes: item.attachment.sizeBytes
              }
            ]
          : restoredRefs.current.has(item.localId)
            ? [restoredRefs.current.get(item.localId)!]
            : []
      ),
    [attachments]
  );

  useEffect(() => {
    const restoreScope = scopeKey;
    const work = { scope: restoreScope, pending: new Set<string>() };
    restoreWork.current = work;
    const current = () =>
      mounted.current && activeScope.current === restoreScope && restoreWork.current === work;
    setRestoreSettled(false);
    const refs = restoreRefsRef.current?.() ?? [];
    restoredRefs.current.clear();
    draftOriginals.current.clear();
    if (!refs.length) {
      // Scope switch into an empty draft: reset the list so the previous
      // scope's attachments never bleed into the new one. The hook owns this
      // reset — callers no longer clear it themselves (their effects run
      // after this one, so a caller-side clear would wipe a finished restore).
      setAttachments((current) => (current.length ? [] : current));
      setRestoreSettled(true);
      setSettledScope(restoreScope);
      return;
    }
    const placeholders = refs.map((ref) => {
      localSequence += 1;
      const localId = `sess-attachment-${localSequence}`;
      restoredRefs.current.set(localId, ref);
      work.pending.add(localId);
      return {
        localId,
        name: ref.name,
        mediaType: ref.mimeType,
        sizeBytes: ref.sizeBytes,
        state: 'uploading' as const
      };
    });
    setAttachments(placeholders);
    void (async () => {
      for (let index = 0; index < refs.length; index += 1) {
        const ref = refs[index]!;
        const placeholder = placeholders[index]!;
        if (!current()) return;
        if (!work.pending.has(placeholder.localId)) continue;
        try {
          let view = await transport.get(ref.fileId);
          for (
            let attempt = 0;
            current() &&
            work.pending.has(placeholder.localId) &&
            view.status === 'pending' &&
            attempt < 12;
            attempt += 1
          ) {
            await new Promise((resolve) => window.setTimeout(resolve, 1500));
            if (!current() || !work.pending.has(placeholder.localId)) break;
            view = await transport.get(ref.fileId);
          }
          if (!current()) return;
          setAttachments((current) =>
            current.map((item) =>
              item.localId === placeholder.localId
                ? {
                    ...item,
                    state: view.status === 'ready' ? 'ready' : 'error',
                    attachment: view,
                    name: view.name,
                    mediaType: view.mediaType,
                    sizeBytes: view.sizeBytes,
                    error:
                      view.status === 'ready'
                        ? undefined
                        : view.status === 'failed'
                          ? parseFailure()
                          : '附件尚未解析完成，恢复后请重试发送'
                  }
                : item
            )
          );
        } catch (error) {
          if (!current()) return;
          setAttachments((current) =>
            current.map((item) =>
              item.localId === placeholder.localId
                ? { ...item, state: 'error', error: attachmentReadFailure(error, '附件恢复失败') }
                : item
            )
          );
        }
        work.pending.delete(placeholder.localId);
      }
      // Every stored ref was re-fetched (or failed honestly): the draft is
      // authoritative again and later changes may persist.
      if (current()) {
        setSettledScope(restoreScope);
        setRestoreSettled(true);
      }
    })();
  }, [scope, userId, scopeKey, restoreRevision, transport]);

  return {
    attachments,
    handleFiles,
    importAttachment,
    removeAttachment,
    removeMany,
    submitRefs,
    uploadedRefs,
    restoreSettled: restoreSettled && settledScope === scopeKey,
    clear
  };
}
