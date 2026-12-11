import type { ComponentPropsWithoutRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { Link } from 'react-router-dom';
import remarkGfm from 'remark-gfm';
import { remarkAttentionSources } from '@keeco/shared/attentionSourceText';
import '@keeco/components/advanced/ResourceMarkdown.css';

const components: Components = {
  a: ({ href, title, children }) => {
    if (!href) return <>{children}</>;
    if (href.startsWith('/session/'))
      return (
        <Link to={href} title={title}>
          {children}
        </Link>
      );
    return (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img: ({ alt }) => alt ?? null
};

export function KeeMarkdown({
  children,
  className = '',
  attentionSources = false,
  ...props
}: ComponentPropsWithoutRef<'div'> & { children: string; attentionSources?: boolean }) {
  return (
    <div {...props} className={`kee-markdown resource-markdown ${className}`.trimEnd()}>
      <ReactMarkdown
        remarkPlugins={attentionSources ? [remarkGfm, remarkAttentionSources] : [remarkGfm]}
        components={components}
        skipHtml
      >
        {children}
      </ReactMarkdown>
    </div>
  );
}
