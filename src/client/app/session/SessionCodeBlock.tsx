import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { renderTimelineCode } from '../plugins/sessionTimeline';
import { MessageBlockTools } from '@keeco/components/advanced/conversation/MessageBlockTools';
import { Children, isValidElement, type ReactNode } from 'react';

/** Keep code literal and copy the exact source, with an honest clipboard failure. */
export default function SessionCodeBlock({
  children,
  renderDiagrams = true
}: {
  children?: ReactNode;
  renderDiagrams?: boolean;
}) {
  useInterfaceLanguage();
  const child = Children.toArray(children)[0];
  const props = isValidElement<{ className?: string; children?: ReactNode }>(child)
    ? child.props
    : undefined;
  const text = typeof props?.children === 'string' ? props.children : undefined;
  const language = props?.className?.match(/language-([^\s]+)/)?.[1] ?? interfaceCopy('代码');
  if (renderDiagrams && text !== undefined) {
    const view = renderTimelineCode(language, text);
    if (view) return view;
  }
  return (
    <div className="sess-code-block keeco-message-code-block">
      <div className="sess-code-head">
        <span>{language}</span>
        {text !== undefined && <MessageBlockTools title={language} text={text} />}
      </div>
      <pre>{children}</pre>
    </div>
  );
}
