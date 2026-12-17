import { useEffect, useRef, useState } from 'react';
import {
  mobileDeviceCapabilities,
  mobileShareWaiting,
  performMobileDeviceAction
} from '../../shared/api/mobileDevice';
import type { MobileDeviceAction } from '@keeco/contracts/mobile-device';

// One pending share goes to one composer, whichever asks first.
let receiving = false;

export function useMobileMediaPicker(
  importAttachment: (id: string) => Promise<void>,
  disabled: boolean,
  scope: string,
  /** Takes text another app shared to KeeCo; a shared file arrives through importAttachment. */
  receiveText?: (text: string) => void
) {
  const [available, setAvailable] = useState<MobileDeviceAction[]>([]);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    action: 'media.pick' | 'file.pick' | 'share.receive';
    message: string;
    scope: string;
    onImported: (() => void) | undefined;
  }>();
  const pending = useRef<AbortController | null>(null);
  const receive = useRef<() => void>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const refresh = () => {
      void mobileDeviceCapabilities(controller.signal)
        .then(async (actions) => {
          if (controller.signal.aborted) return;
          setAvailable(actions);
          if (
            actions.includes('share.receive') &&
            (await mobileShareWaiting(controller.signal)) &&
            !controller.signal.aborted
          )
            receive.current?.();
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      pending.current?.abort();
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const select = (
    action: 'media.pick' | 'file.pick' | 'share.receive',
    onImported?: () => void
  ) => {
    if (pending.current || disabled || (action !== 'share.receive' && !available.includes(action)))
      return;
    if (action === 'share.receive') {
      if (receiving) return;
      receiving = true;
    }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFailure(undefined);
    // Capture this draft's importer before the system picker opens.
    void performMobileDeviceAction(action, {}, controller.signal)
      .then(async (result) => {
        if (controller.signal.aborted) return;
        if (result.data && 'text' in result.data) receiveText?.(result.data.text);
        if (result.attachmentId) {
          await importAttachment(result.attachmentId);
          if (!controller.signal.aborted) onImported?.();
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setFailure({
            action,
            scope,
            onImported,
            message: error instanceof Error ? error.message : '文件选择失败。'
          });
      })
      .finally(() => {
        if (action === 'share.receive') receiving = false;
        pending.current = null;
        if (!controller.signal.aborted) setBusy(false);
      });
  };
  receive.current = () => select('share.receive');
  return {
    selectPhotos: available.includes('media.pick') ? () => select('media.pick') : undefined,
    error: failure?.scope === scope ? failure.message : '',
    dismiss: () => setFailure(undefined),
    retry:
      failure?.scope === scope && !disabled && !busy && available.includes(failure.action)
        ? () => select(failure.action, failure.onImported)
        : undefined,
    busy,
    selectFile: available.includes('file.pick')
      ? (onImported?: () => void) => select('file.pick', onImported)
      : undefined
  };
}
