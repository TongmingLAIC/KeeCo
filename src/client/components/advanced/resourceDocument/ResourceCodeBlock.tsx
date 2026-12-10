import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { memo, useEffect, useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { IconButton, copyTextToClipboard } from '../../basic';
import { highlightCodeSource, shikiCodeFragment, shikiLanguageFromName } from './codeHighlight';

export const ResourceCodeBlock = memo(function ResourceCodeBlock({
  code,
  language,
  title
}: {
  code: string;
  language: string;
  title?: string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    setCopyState('idle');
  }, [code]);
  const shikiLanguage = shikiLanguageFromName(language);
  // The plain text paints first; Shiki swaps in highlighted markup when the
  // grammar chunk has loaded and tokenized.
  const [highlighted, setHighlighted] = useState('');
  useEffect(() => {
    if (!shikiLanguage) return;
    let alive = true;
    void highlightCodeSource(code, shikiLanguage).then((html) => {
      if (alive && html) setHighlighted(shikiCodeFragment(html));
    });
    return () => {
      alive = false;
    };
  }, [code, shikiLanguage]);
  const content = useMemo(
    () =>
      highlighted ? (
        <code className="codeBlockLines" dangerouslySetInnerHTML={{ __html: highlighted }} />
      ) : (
        <code className="codeBlockLines">{code}</code>
      ),
    [code, highlighted]
  );
  async function copy() {
    try {
      setCopyState((await copyTextToClipboard(code)) ? 'done' : 'failed');
    } catch {
      setCopyState('failed');
    }
  }
  return (
    <div className="codeBlockContainer">
      {title && <div className="codeBlockTitle">{title}</div>}
      <div className="codeBlockContent">
        <pre className="codeBlock" tabIndex={0}>
          {content}
        </pre>
        <IconButton
          className="resource-document-copy"
          onClick={() => void copy()}
          label={copyState === 'done' ? interfaceCopy('代码已复制') : interfaceCopy('复制代码')}
          title={interfaceCopy('复制代码')}
          icon={copyState === 'done' ? <Check size={16} /> : <Copy size={16} />}
        />
      </div>
      {copyState === 'failed' && (
        <StatusNotice as="p" tone="error" role="status">
          {interfaceCopy('复制失败，请选中代码后复制。')}
        </StatusNotice>
      )}
    </div>
  );
});
