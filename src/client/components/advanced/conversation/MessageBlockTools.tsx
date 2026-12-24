import { Maximize2 } from 'lucide-react';
import { useRef, useState, type ReactNode, type TableHTMLAttributes } from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Modal } from '../../basic';
import { MessageActionButton, MessageCopyButton } from '../MessageActionButton';
import { bindMessageTools } from './messageToolsPress';
import './MessageBlockTools.css';

export function MessageBlockTools({
  title,
  text,
  actions,
  children
}: { title: string; actions?: ReactNode } & (
  { text: string; children?: ReactNode } | { text: () => string; children: ReactNode }
)) {
  useInterfaceLanguage();
  const [preview, setPreview] = useState<'open' | 'closing' | 'closed'>('closed');
  const copyLabel =
    typeof text === 'string'
      ? interfaceCopy('复制代码')
      : interfaceCopy('复制{{label}}', { label: title });
  return (
    <>
      <div
        ref={bindMessageTools}
        className="keeco-message-tools keeco-block-tools"
        role="group"
        aria-label={title}
      >
        {actions}
        <MessageCopyButton label={copyLabel} text={text} />
        <MessageActionButton
          aria-label={interfaceCopy('放大')}
          aria-haspopup="dialog"
          onClick={() => setPreview('open')}
        >
          <Maximize2 size={15} aria-hidden />
        </MessageActionButton>
      </div>
      {preview !== 'closed' && (
        <Modal
          open={preview === 'open'}
          overlaySize="wide"
          mobileFullscreen={false}
          mobileCentered
          title={title}
          headerHidden
          footer={null}
          onCancel={() => setPreview('closing')}
          afterClose={() => setPreview('closed')}
        >
          <div className="keeco-message-markdown keeco-block-preview">
            {children ??
              (typeof text === 'string' && (
                <pre>
                  <code>{text}</code>
                </pre>
              ))}
          </div>
        </Modal>
      )}
    </>
  );
}

export function MessageMarkdownTable({
  regionClass,
  ...props
}: TableHTMLAttributes<HTMLTableElement> & { regionClass: string }) {
  useInterfaceLanguage();
  const container = useRef<HTMLDivElement>(null);
  const title = interfaceCopy('表格');
  function tableText() {
    const table = container.current?.querySelector('table');
    if (!table) return '';
    return Array.from(table.rows, (row) =>
      Array.from(row.cells, (cell) =>
        (cell.innerText ?? cell.textContent).replace(/[\t\r\n]+/g, ' ')
      ).join('\t')
    ).join('\n');
  }
  const table = (
    <div className={regionClass} role="region" aria-label={title} tabIndex={0}>
      <table {...props} />
    </div>
  );
  return (
    <div className="keeco-message-table-block" ref={container}>
      <MessageBlockTools title={title} text={tableText}>
        {table}
      </MessageBlockTools>
      {table}
    </div>
  );
}
