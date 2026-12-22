import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { ConfirmActionButton } from '@keeco/components/basic/ConfirmActionButton';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { apiGet, apiRequest } from '../../shared/api/client';
import { useFileReadOnlyPresentation } from '../../shared/hooks/useFileReadOnlyPresentation';
import { useOfficePreview } from '@keeco/plugins/documents/client/OfficePreview';
import {
  documentCollaborationStateSchema,
  type DocumentCollaborationState
} from '@keeco/contracts';

type SavedState = { revision: number; state: DocumentCollaborationState };
type LocalDraft = {
  revision: number;
  baseline: DocumentCollaborationState;
  state: DocumentCollaborationState;
};
type Sync = { ready: boolean; saveNow: () => Promise<void>; notice?: ReactNode };
const SyncContext = createContext<Sync>({ ready: true, saveNow: async () => {} });
export const useDocumentCollaborationSync = () => useContext(SyncContext);

/** Keep the conversation and all tab children mounted when the working document changes. */
export function DocumentCollaborationSync({
  documentId: requestedDocumentId,
  children
}: {
  documentId?: string;
  children: ReactNode;
}) {
  const documentId = useFileReadOnlyPresentation() ? undefined : requestedDocumentId;
  const { officeCollaborationKey } = useOfficePreview();
  const scope = officeCollaborationKey + ':' + (documentId || 'no-document');
  const [status, setStatus] = useState<{ scope: string; sync: Sync }>();
  const report = useCallback((sync: Sync) => setStatus({ scope, sync }), [scope]);
  const pending = useCallback(
    () => (documentId ? Promise.reject(new Error('请先恢复文档修改记录。')) : Promise.resolve()),
    [documentId]
  );
  return (
    <SyncContext.Provider
      value={status?.scope === scope ? status.sync : { ready: !documentId, saveNow: pending }}
    >
      <DocumentSyncWorker key={scope} documentId={documentId} onSync={report} />
      {children}
    </SyncContext.Provider>
  );
}

/** Serialized CAS writes; a lost response is reconciled before retrying. */
function DocumentSyncWorker({
  documentId,
  onSync
}: {
  documentId?: string;
  onSync: (sync: Sync) => void;
}) {
  const {
    officeCollaborationKey,
    officeCollaborationState,
    getOfficeCollaborationState,
    restoreOfficeCollaborationState
  } = useOfficePreview();
  const [ready, setReady] = useState(!documentId);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const baseline = useRef<SavedState | undefined>(undefined);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const failedState = useRef<DocumentCollaborationState | undefined>(undefined);
  const mounted = useRef(true);
  const url = `/api/v1/documents/${encodeURIComponent(documentId ?? '')}/collaboration`;
  const cacheKey =
    officeCollaborationKey && documentId
      ? `keeco.document.review-draft.v1:${officeCollaborationKey}:${documentId}`
      : undefined;
  const readDraft = useCallback((): LocalDraft | undefined => {
    if (!cacheKey) return;
    try {
      const draft = JSON.parse(localStorage.getItem(cacheKey) ?? 'null') as LocalDraft | null;
      if (!draft || !Number.isSafeInteger(draft.revision) || draft.revision < 0) return;
      const base = documentCollaborationStateSchema.safeParse(draft.baseline);
      const state = documentCollaborationStateSchema.safeParse(draft.state);
      if (
        base.success &&
        state.success &&
        [...state.data.annotations, ...state.data.submitted].every(
          (entry) => entry.selection.documentId === documentId
        )
      )
        return { revision: draft.revision, baseline: base.data, state: state.data };
    } catch {
      /* Storage unavailable: keep the active in-memory draft. */
    }
  }, [cacheKey, documentId]);
  const writeDraft = useCallback(
    (state: DocumentCollaborationState) => {
      if (!cacheKey || !baseline.current) return;
      try {
        localStorage.setItem(
          cacheKey,
          JSON.stringify({
            revision: baseline.current.revision,
            baseline: baseline.current.state,
            state
          })
        );
      } catch {
        /* The server save still runs. */
      }
    },
    [cacheKey]
  );
  const removeDraft = useCallback(() => {
    if (!cacheKey) return;
    try {
      localStorage.removeItem(cacheKey);
    } catch {
      /* Best effort. */
    }
  }, [cacheKey]);
  const getState = useRef(getOfficeCollaborationState);
  getState.current = getOfficeCollaborationState;
  const restore = useRef(restoreOfficeCollaborationState);
  restore.current = restoreOfficeCollaborationState;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!documentId) return;
    let active = true;
    setReady(false);
    setError('');
    void apiGet<SavedState>(url)
      .then((saved) => {
        if (!active) return;
        const local = readDraft();
        if (local) {
          if (JSON.stringify(saved.state) === JSON.stringify(local.state)) {
            removeDraft();
            restore.current?.(documentId, saved.state);
          } else {
            restore.current?.(documentId, local.state);
            if (JSON.stringify(saved.state) !== JSON.stringify(local.baseline)) {
              baseline.current = { revision: local.revision, state: local.baseline };
              failedState.current = local.state;
              throw new Error('批注已在其他窗口更新。当前修改仍保留，请重新加载服务端记录后核对。');
            }
          }
        } else if (failedState.current && baseline.current) {
          // A successful but response-lost write is already durable. A foreign
          // change leaves the local draft intact and requires explicit reload.
          if (
            JSON.stringify(saved.state) !== JSON.stringify(failedState.current) &&
            JSON.stringify(saved.state) !== JSON.stringify(baseline.current.state)
          )
            throw new Error('批注已在其他窗口更新。当前修改仍保留，请重新加载服务端记录后核对。');
        } else if (saved.revision > 0) {
          restore.current?.(documentId, saved.state);
        }
        baseline.current = saved;
        failedState.current = undefined;
        setReady(true);
      })
      .catch((reason: unknown) => {
        if (active)
          setError(reason instanceof Error ? reason.message : '文档修改记录加载失败，请重试。');
      });
    return () => {
      active = false;
    };
  }, [documentId, url, retry, readDraft, removeDraft]);

  const saveNow = useCallback(() => {
    if (!documentId) return Promise.resolve();
    const state = getState.current?.(documentId);
    if (!state || !ready || !baseline.current)
      return Promise.reject(new Error('请先恢复文档修改记录。'));
    writeDraft(state);
    const next = chain.current
      .catch(() => {})
      .then(async () => {
        if (!mounted.current || !baseline.current) throw new Error('文档已关闭。');
        if (failedState.current) throw new Error('文档修改记录未保存，请重试。');
        if (JSON.stringify(state) === JSON.stringify(baseline.current.state)) return;
        setSaving(true);
        try {
          const saved = await apiRequest<{ revision: number }>(url, {
            method: 'PATCH',
            body: { expectedRevision: baseline.current.revision, state }
          });
          baseline.current = { revision: saved.revision, state };
          const current = getState.current?.(documentId);
          if (current && JSON.stringify(current) !== JSON.stringify(state)) writeDraft(current);
          else removeDraft();
        } catch (reason) {
          failedState.current = state;
          if (mounted.current) {
            setReady(false);
            setError(
              '批注尚未确认保存，当前修改已保留。请重试；若其他窗口已更新，请重新加载后核对。'
            );
          }
          throw reason;
        } finally {
          if (mounted.current) setSaving(false);
        }
      });
    chain.current = next;
    return next;
  }, [documentId, url, ready, writeDraft, removeDraft]);

  useEffect(() => {
    if (!documentId) return;
    const state = getState.current?.(documentId);
    if (
      state &&
      baseline.current &&
      JSON.stringify(state) !== JSON.stringify(baseline.current.state)
    )
      writeDraft(state);
    if (!ready) return;
    const timer = window.setTimeout(() => {
      void saveNow().catch(() => {});
    }, 350);
    return () => window.clearTimeout(timer);
  }, [documentId, ready, officeCollaborationState, saveNow, writeDraft]);

  const notice = useMemo(
    () =>
      documentId && (!ready || saving || error) ? (
        <StatusNotice
          as="div"
          tone={error ? 'error' : 'loading'}
          placement="overlay"
          className="sess-document-sync"
          role={error ? 'alert' : 'status'}
          actions={
            error && (
              <>
                <ControlButton htmlType="button" onClick={() => setRetry((value) => value + 1)}>
                  重试
                </ControlButton>
                <ConfirmActionButton
                  htmlType="button"
                  confirmTitle="重新加载服务端记录？"
                  confirmContent="重新加载会替换当前未保存的批注。"
                  onConfirm={() => {
                    failedState.current = undefined;
                    baseline.current = undefined;
                    removeDraft();
                    setRetry((value) => value + 1);
                  }}
                >
                  重新加载服务端记录
                </ConfirmActionButton>
              </>
            )
          }
        >
          {error || (saving ? '正在保存文档修改记录…' : '正在恢复文档修改记录…')}
        </StatusNotice>
      ) : undefined,
    [documentId, error, ready, removeDraft, saving]
  );
  useLayoutEffect(() => {
    onSync({ ready, saveNow, notice });
  }, [notice, onSync, ready, saveNow]);
  return null;
}
