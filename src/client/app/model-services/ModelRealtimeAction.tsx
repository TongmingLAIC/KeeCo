import { useEffect, useRef, useState } from 'react';
import { Alert, Button, CopyableText, Input, Modal, Space } from '@keeco/components/basic';
import { FilePicker } from '@keeco/components/basic/SpecialFields';
import { modelRealtimeGateway } from '@keeco/contracts/model-protocol';
import { apiURL } from '@keeco/shared/api/client';
import { getActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import './ModelExtensionAction.css';

export function ModelRealtimeAction({ model, disabled }: { model: string; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="text" disabled={disabled} onClick={() => setOpen(true)}>
        {copy('实时连接')}
      </Button>
      {open && !disabled && (
        <RealtimeDialog key={model} model={model} close={() => setOpen(false)} />
      )}
    </>
  );
}

function RealtimeDialog({ model, close }: { model: string; close(): void }) {
  const socket = useRef<WebSocket | null>(null);
  const [state, setState] = useState<'idle' | 'connecting' | 'ready' | 'finishing' | 'closed'>(
    'idle'
  );
  const [error, setError] = useState('');
  const [input, setInput] = useState('{}');
  const [output, setOutput] = useState<string[]>([]);
  const [binary, setBinary] = useState<ArrayBuffer>();
  const file = useRef<HTMLInputElement>(null);
  useEffect(
    () => () => {
      const current = socket.current;
      socket.current = null;
      current?.close();
    },
    []
  );
  function connect() {
    if (socket.current) return;
    setOutput([]);
    setBinary(undefined);
    setError('');
    const failed = () => setError(copy('无法建立或维持实时连接，请检查模型配置和权限。'));
    try {
      const url = new URL(
        apiURL(modelRealtimeGateway.sessionPath, { model, tid: getActiveTenantScope() }),
        window.location.href
      );
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const channel = new WebSocket(url, modelRealtimeGateway.subprotocol);
      socket.current = channel;
      setState('connecting');
      channel.binaryType = 'arraybuffer';
      let ready = false;
      channel.onmessage = ({ data }) => {
        if (socket.current !== channel) return;
        if (!ready) {
          try {
            if (typeof data === 'string' && JSON.parse(data)?.type === 'ready') {
              ready = true;
              setState('ready');
              return;
            }
          } catch {
            /* The host always opens with a JSON ready event. */
          }
          failed();
          channel.close();
          return;
        }
        if (data instanceof ArrayBuffer) setBinary(data);
        const line =
          typeof data === 'string'
            ? data.length > 8192
              ? data.slice(0, 8192) + '…'
              : data
            : copy('二进制消息（{{count}} 字节）', { count: data.byteLength });
        setOutput((lines) => [...lines.slice(-19), line]);
      };
      channel.onclose = ({ code }) => {
        if (socket.current !== channel) return;
        socket.current = null;
        setState('closed');
        if (code !== 1000 || !ready) failed();
      };
    } catch {
      failed();
      setState('closed');
    }
  }
  function send(payload: string | File, finish = false) {
    if (state !== 'ready' || socket.current?.readyState !== WebSocket.OPEN) return;
    if (
      (typeof payload === 'string' ? new TextEncoder().encode(payload).length : payload.size) >
      modelRealtimeGateway.maxMessageBytes
    ) {
      setError(copy('每条消息最多 1 MiB。'));
      return;
    }
    socket.current.send(payload);
    setError('');
    if (finish) setState('finishing');
  }
  function sendJson() {
    try {
      const data = JSON.parse(input);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        send(input, data.type === 'finish' && Object.keys(data).length === 1);
        return;
      }
    } catch {
      /* Report the same error for non-object JSON. */
    }
    setError(copy('请输入 JSON 对象。'));
  }
  return (
    <Modal open title={copy('实时连接')} onCancel={close} footer={null}>
      <div className="model-extension-operation">
        <CopyableText code value={model} />
        <span>{copy('连接后会向模型供应商发送消息，可能产生费用。')}</span>
        <Input.TextArea
          aria-label={copy('输入参数（JSON）')}
          autoSize={{ minRows: 3, maxRows: 10 }}
          value={input}
          onChange={(event) => setInput(event.target.value)}
        />
        <Space wrap>
          {state === 'ready' ? (
            <>
              <Button type="primary" onClick={sendJson}>
                {copy('发送 JSON')}
              </Button>
              <FilePicker
                hidden
                ref={file}
                onChange={(event) => {
                  const selected = event.target.files?.[0];
                  event.target.value = '';
                  if (selected) send(selected);
                }}
              />
              <Button onClick={() => file.current?.click()}>{copy('发送二进制文件')}</Button>
              <Button onClick={() => send('{"type":"finish"}', true)}>{copy('结束连接')}</Button>
            </>
          ) : (
            <Button
              type="primary"
              loading={state === 'connecting' || state === 'finishing'}
              onClick={connect}
            >
              {copy('连接')}
            </Button>
          )}
          {state === 'closed' && <span>{copy('连接已关闭')}</span>}
          {binary && (
            <Button
              onClick={() => {
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob([binary]));
                link.download = 'message.bin';
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 1000);
              }}
            >
              {copy('下载最近的二进制消息')}
            </Button>
          )}
        </Space>
        {error && <Alert type="error" title={error} />}
        {!!output.length && (
          <pre tabIndex={0} role="log">
            {output.join('\n')}
          </pre>
        )}
      </div>
    </Modal>
  );
}
