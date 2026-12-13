import { useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowRight, X } from 'lucide-react';
import { IconButton } from '@keeco/components/basic/Controls';
import { Input, Modal, type InputRef } from '@keeco/components/basic';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

export function DirectoryAddressInput({
  input,
  location,
  onNavigate,
  onClose
}: {
  input: RefObject<InputRef | null>;
  location: string;
  onNavigate: (value: string, signal: AbortSignal) => Promise<void>;
  onClose: () => void;
}) {
  const [value, setValue] = useState(location);
  const [invalid, setInvalid] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    input.current?.focus({ cursor: 'all' });
    return () => request.current?.abort();
  }, [input]);
  async function submit() {
    if (request.current || error !== null || !value.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setInvalid(false);
    try {
      await onNavigate(value, controller.signal);
      if (!controller.signal.aborted) onClose();
    } catch (reason) {
      if (!controller.signal.aborted) {
        setInvalid(true);
        setError(reason instanceof Error ? reason.message : '');
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function dismissError() {
    setError(null);
  }
  return (
    <>
      <form
        className="file-system-address-input"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
          event.stopPropagation();
          onClose();
        }}
      >
        <Input
          ref={input}
          aria-label={interfaceCopy('文件夹路径')}
          aria-invalid={invalid}
          status={invalid ? 'error' : undefined}
          placeholder={interfaceCopy('输入文件名或路径…')}
          value={value}
          readOnly={busy}
          maxLength={4096}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
          }}
          onChange={(event) => {
            setValue(event.target.value);
            setInvalid(false);
          }}
        />
        <IconButton
          htmlType="submit"
          label={interfaceCopy('打开')}
          icon={<ArrowRight size={16} />}
          disabled={!value.trim() || busy}
        />
        <IconButton label={interfaceCopy('取消')} icon={<X size={16} />} onClick={onClose} />
      </form>
      <Modal
        open={error !== null}
        title={interfaceCopy('目录读取失败')}
        okText={interfaceCopy('确定')}
        footer={(_, { OkBtn }) => <OkBtn />}
        onOk={dismissError}
        onCancel={dismissError}
        afterClose={() => input.current?.focus({ preventScroll: true })}
      >
        {error}
      </Modal>
    </>
  );
}
