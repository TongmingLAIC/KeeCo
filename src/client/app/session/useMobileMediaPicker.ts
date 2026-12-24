import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  describeMobileDevice,
  importMobileFileCopy,
  performMobileDeviceAction
} from '../../shared/api/mobileDevice';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  mobileDeviceActions,
  MOBILE_SELECTION_MAX_FILES,
  type MobileDeviceAction
} from '@keeco/contracts/mobile-device';
import type { AttachmentSource, AttachmentNotice } from '@keeco/shared/pluginUI/deviceAttachments';
import { currentDeviceAttachments, type AttachmentRequest } from '../plugins/deviceAttachments';
import { getSessionGeneration, isSessionAttemptPending } from '../../shared/api/session';
import type { SessionAttachmentRef } from './types';

type Selection = { ids: string[]; text?: string };
type ImportFailure = {
  request: AttachmentRequest;
  message: string;
  scope: string;
  onImported?: () => void;
  remaining?: Selection;
  unclaimed?: boolean;
  canImportCopy?: boolean;
};

// Two composers can briefly coexist during navigation. A description acquired before a
// different composer claimed the share cannot be used to start a second receive.
let receiving = false;
let shareRevision = 0;

export function useMobileMediaPicker(
  importAttachment: (id: string) => Promise<void>,
  disabled: boolean,
  scope: string,
  receiveText?: (text: string) => void,
  {
    owner,
    remote = false,
    active,
    shareFiles,
    onShareError
  }: {
    owner?: string;
    remote?: boolean;
    active?: () => boolean;
    shareFiles?: readonly SessionAttachmentRef[];
    onShareError?: (message?: string) => void;
  } = {}
) {
  const { inbox, sources, batches } = currentDeviceAttachments();
  const granted = useRef<{ actions: MobileDeviceAction[]; multiShare: boolean } | undefined>(
    undefined
  );
  const [available, setAvailable] = useState<MobileDeviceAction[]>([]);
  const [checkedDraft, setCheckedDraft] = useState<string>();
  const [multiShare, setMultiShare] = useState(false);
  const [waiting, setWaiting] = useState<{ draft: string; revision: number }>();
  const [busy, setBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState<AttachmentNotice & { draft: string }>();
  useEffect(() => {
    if (!exportNotice || exportNotice.tone === 'warning') return;
    const timer = setTimeout(() => setExportNotice(undefined), 5000);
    return () => clearTimeout(timer);
  }, [exportNotice]);
  const [failure, setFailure] = useState<ImportFailure>();
  const pending = useRef<AbortController | null>(null);
  const receive = useRef<() => void>(undefined);
  const refresh = useRef<(automatic: boolean) => void>(undefined);
  const checkAfterPicker = useRef(false);
  const generation = getSessionGeneration();
  const draft = JSON.stringify([owner, generation, scope, remote]);
  const current = useRef(draft);
  const failed = failure?.scope === draft ? failure : undefined;
  useLayoutEffect(() => {
    current.current = draft;
  }, [draft]);
  useLayoutEffect(
    () => () => {
      granted.current = undefined;
      pending.current?.abort();
    },
    [owner, generation]
  );

  useEffect(() => {
    const controller = new AbortController();
    let revision = 0;
    const check = (automatic: boolean) => {
      if (document.hidden) return;
      if (pending.current) {
        checkAfterPicker.current = true;
        return;
      }
      const attempt = ++revision;
      const before = shareRevision;
      void describeMobileDevice(controller.signal)
        .then(({ actions, shared, multiShare }) => {
          if (controller.signal.aborted || attempt !== revision || current.current !== draft)
            return;
          setCheckedDraft(draft);
          granted.current = { actions, multiShare: multiShare === true };
          setAvailable(actions);
          setMultiShare(multiShare === true);
          const waiting =
            shared &&
            inbox &&
            actions.includes(inbox.action) &&
            !receiving &&
            before === shareRevision;
          setWaiting(waiting ? { draft, revision: before } : undefined);
          if (waiting && automatic && !disabled && !remote && !document.hidden) receive.current?.();
        })
        .catch(() => {
          if (!controller.signal.aborted && attempt === revision) {
            setCheckedDraft(draft);
            granted.current = undefined;
            setAvailable([]);
            setMultiShare(false);
            setWaiting(undefined);
          }
        });
    };
    const resume = () => check(true);
    refresh.current = check;
    resume();
    window.addEventListener('focus', resume);
    if (inbox) window.addEventListener(inbox.event, resume);
    window.addEventListener('keeco-ui-plugins-changed', resume);
    document.addEventListener('visibilitychange', resume);
    return () => {
      controller.abort();
      refresh.current = undefined;
      window.removeEventListener('focus', resume);
      if (inbox) window.removeEventListener(inbox.event, resume);
      window.removeEventListener('keeco-ui-plugins-changed', resume);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [disabled, draft, remote, inbox]);

  const select = (
    request: AttachmentRequest,
    onImported?: () => void,
    remaining?: Selection,
    copy = false
  ) => {
    const { action } = request;
    if (
      pending.current ||
      disabled ||
      current.current !== draft ||
      isSessionAttemptPending() ||
      generation !== getSessionGeneration() ||
      (failed?.remaining && !remaining) ||
      !granted.current?.actions.includes(action) ||
      (request.kind === 'batch' &&
        !request.available({
          multiShare: granted.current.multiShare,
          localOwner: !!owner && checkedDraft === draft
        }))
    )
      return;
    if (request.kind === 'inbox' && !remaining) {
      if (receiving || document.hidden || !receiveText) return;
      receiving = true;
      shareRevision++;
      setWaiting(undefined);
    }
    const controller = new AbortController();
    pending.current = controller;
    setExportNotice(undefined);
    setBusy(true);
    setFailure(undefined);
    const expired = () => controller.signal.aborted || generation !== getSessionGeneration();
    const consuming = request.kind === 'inbox' && !remaining;
    const run = async () => {
      if (!remaining) {
        const result =
          copy && request.kind === 'picker' && request.canImportCopy
            ? await importMobileFileCopy(controller.signal)
            : await performMobileDeviceAction(action, request.input ?? {}, controller.signal);
        if (expired()) return;
        if (request.kind === 'batch') {
          if (current.current !== draft) return;
          const notice = request.completed(
            result,
            1 + request.input.additionalAttachmentIds.length
          );
          if (notice) setExportNotice({ draft, ...notice });
          return;
        }
        if (result.status !== 'completed') return;
        remaining = {
          ids: [
            ...new Set(result.attachmentIds ?? (result.attachmentId ? [result.attachmentId] : []))
          ],
          text: request.kind === 'inbox' ? request.caption(result.data) : undefined
        };
        // Persist the local caption while the host revalidates file metadata. A remote
        // draft gets the caption only once all confirmed transfers succeed.
        if (!remote && remaining.text) {
          receiveText?.(remaining.text);
          remaining.text = undefined;
        }
      }
      // A share is consumed when the native request finishes. Retry only the unfinished
      // imports, never the system share or the files already uploaded to another device.
      while (remaining.ids.length) {
        if (expired()) return;
        await importAttachment(remaining.ids[0]!);
        remaining.ids.shift();
      }
      if (expired()) return;
      if (remaining.text) receiveText?.(remaining.text);
      if (current.current === draft) onImported?.();
    };
    let succeeded = false;
    void run()
      .then(() => {
        succeeded = true;
      })
      .catch((error) => {
        if (request.kind === 'batch') {
          if (!expired() && current.current === draft) {
            const message = request.failed(error);
            if (request.destination === 'share') onShareError?.(message);
            else setExportNotice({ draft, tone: 'warning', message });
          }
          return;
        }
        if (!expired())
          setFailure({
            request,
            scope: draft,
            remaining,
            canImportCopy:
              !copy && !remaining && request.kind === 'picker' && request.canImportCopy?.(error),
            unclaimed: request.kind === 'inbox' && !remaining && request.unclaimed(error),
            onImported,
            message: error instanceof Error ? error.message : interfaceCopy('文件选择失败。')
          });
      })
      .finally(() => {
        if (consuming) {
          receiving = false;
          shareRevision++;
        }
        pending.current = null;
        setBusy(false);
        const notified = checkAfterPicker.current;
        checkAfterPicker.current = false;
        if (notified || consuming) refresh.current?.(notified && succeeded && !expired());
      });
  };
  receive.current = () => {
    if (inbox && (!failed || failed.unclaimed) && (!active || active())) select(inbox);
  };
  const capture = (source: AttachmentSource) => {
    const request = sources[source];
    return request && available.includes(request.action)
      ? (onImported?: () => void) => select(request, source === 'file' ? onImported : undefined)
      : undefined;
  };
  const batchAction = (destination: keyof typeof batches) => {
    const request = batches[destination];
    if (
      disabled ||
      remote ||
      !shareFiles ||
      shareFiles.length < 2 ||
      shareFiles.length > MOBILE_SELECTION_MAX_FILES ||
      !request ||
      !available.includes(request.action) ||
      !request.available({ multiShare, localOwner: !!owner && checkedDraft === draft })
    )
      return;
    return () => {
      if (
        document.hidden ||
        pending.current ||
        (active && !active()) ||
        current.current !== draft ||
        generation !== getSessionGeneration()
      )
        return;
      const input = {
        attachmentId: shareFiles[0]!.fileId,
        additionalAttachmentIds: shareFiles.slice(1).map((file) => file.fileId)
      };
      if (
        shareFiles.reduce((bytes, file) => bytes + file.sizeBytes, 0) > 16 * 1024 * 1024 ||
        !mobileDeviceActions[request.action].safeParse(input).success ||
        shareFiles.some((file) => request.validSize?.(file.sizeBytes) === false)
      ) {
        const message = request.invalid();
        if (destination === 'share') onShareError?.(message);
        else setExportNotice({ draft, tone: 'warning', message });
        return;
      }
      if (destination === 'share') onShareError?.();
      select({ ...request, input });
    };
  };
  return {
    readyForEntry: checkedDraft === draft && !remote,
    shareAttachments: batchAction('share'),
    exportAttachments: batchAction('export'),
    exportNotice: exportNotice?.draft === draft ? exportNotice : undefined,
    dismissExport: () => setExportNotice(undefined),
    incomingShare:
      inbox && waiting?.draft === draft && !disabled && !busy && !failed && receiveText
        ? {
            draft,
            remote,
            receive: () => {
              if (waiting.revision !== shareRevision) refresh.current?.(false);
              else select(inbox);
            }
          }
        : undefined,
    nativeCapture: hostCapability('mobileRuntime')
      ? {
          photo: capture('photo'),
          video: capture('video'),
          audio: capture('audio'),
          screen: capture('screen'),
          scan: capture('scan')
        }
      : undefined,
    selectPhotos: capture('photos'),
    error: failed?.message ?? '',
    unfinished: Boolean(failed?.remaining || failed?.unclaimed),
    dismiss: () => setFailure(undefined),
    importCopy:
      failed?.canImportCopy && !disabled && !busy && available.includes(failed.request.action)
        ? () => select(failed.request, failed.onImported, undefined, true)
        : undefined,
    retry:
      failed &&
      !disabled &&
      !busy &&
      available.includes(failed.request.action) &&
      (failed.remaining ||
        failed.request.kind !== 'inbox' ||
        (failed.unclaimed && waiting?.draft === draft && waiting.revision === shareRevision))
        ? () => select(failed.request, failed.onImported, failed.remaining)
        : undefined,
    busy,
    selectFile: capture('file')
  };
}
