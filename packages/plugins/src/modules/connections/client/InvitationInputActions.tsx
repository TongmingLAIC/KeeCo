import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ClipboardPaste, FileDown, FileUp } from 'lucide-react';
import { Button, FilePicker, StatusNotice } from '@keeco/components/basic';
import { canReadClipboardText, readTextFromClipboard } from '@keeco/components/basic/copyText';
import { CONNECTION_CODE_LIMIT, readConnectionCode } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';

export function InvitationInputActions({
  onCode,
  onError,
  disabled,
  compactClipboardIcon,
  allowOtherCodes = false
}: {
  onCode(code: string): void;
  onError(error: string): void;
  disabled: boolean;
  compactClipboardIcon?: ReactNode;
  allowOtherCodes?: boolean;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState<'file' | 'clipboard'>();
  const revision = useRef(0);
  useEffect(
    () => () => {
      revision.current++;
    },
    [disabled]
  );
  const load = async (file?: File) => {
    if (reading || disabled) return;
    const current = ++revision.current;
    setReading(file ? 'file' : 'clipboard');
    onError('');
    try {
      let value: string;
      try {
        if (file && (!file.size || file.size > CONNECTION_CODE_LIMIT)) throw new Error();
        value = (await (file ? file.text() : readTextFromClipboard())).trim();
      } catch {
        if (current !== revision.current) return;
        onError(
          copy(
            file
              ? '无法读取邀请文件，请选择织星导出的文本文件。'
              : '无法读取剪贴板，请手动粘贴连接码。'
          )
        );
        return;
      }
      if (current !== revision.current) return;
      if (file || !allowOtherCodes) {
        const invitation = readConnectionCode(value);
        if (invitation.kind !== 'device') throw new Error();
      }
      onCode(value);
    } catch {
      onError(copy('请使用有效的设备连接码'));
    } finally {
      setReading(undefined);
    }
  };
  return (
    <>
      {canReadClipboardText() && (
        <Button
          icon={compactClipboardIcon ?? <ClipboardPaste size={16} aria-hidden />}
          aria-label={copy('粘贴连接码')}
          type={compactClipboardIcon ? 'text' : 'default'}
          disabled={disabled || !!reading}
          loading={reading === 'clipboard'}
          onClick={() => void load()}
        >
          {!compactClipboardIcon && copy('粘贴连接码')}
        </Button>
      )}
      <FilePicker
        hidden
        accept=".txt,text/plain"
        ref={picker}
        aria-label={copy('选择邀请文件')}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void load(file);
        }}
      />
      <Button
        icon={<FileUp size={16} aria-hidden />}
        aria-label={copy('导入邀请文件')}
        type={compactClipboardIcon ? 'text' : 'default'}
        disabled={disabled || !!reading}
        loading={reading === 'file'}
        onClick={() => picker.current?.click()}
      >
        {!compactClipboardIcon && copy('导入邀请文件')}
      </Button>
    </>
  );
}

type SaveFilePicker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
export function SaveInvitation({ code, disabled }: { code: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const save = (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (!save) return null;
  const exportCode = async () => {
    setBusy(true);
    setError(false);
    try {
      if (readConnectionCode(code).kind !== 'device') throw new Error();
      const file = await save.call(window, { suggestedName: 'KeeCo-invitation.txt' });
      const stream = await file.createWritable();
      await stream.write(code);
      await stream.close();
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button
        disabled={disabled}
        loading={busy}
        icon={<FileDown size={16} aria-hidden />}
        onClick={() => void exportCode()}
      >
        {copy('保存邀请文件')}
      </Button>
      {error && (
        <StatusNotice tone="error">{copy('无法保存邀请文件，请复制连接码或扫码。')}</StatusNotice>
      )}
    </>
  );
}
