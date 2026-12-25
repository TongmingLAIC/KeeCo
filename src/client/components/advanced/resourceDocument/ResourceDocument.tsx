import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ResourceCodeBlock } from './ResourceCodeBlock';
import './upstream.generated.css';
import './ResourceDocument.css';

const CONTENTS_MIN = 4;

interface MarkdownTextNode {
  type: string;
  value?: string;
  children?: MarkdownTextNode[];
}
interface MarkdownNode extends MarkdownTextNode {
  depth?: number;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
}
export function markdownNodeText(node: MarkdownTextNode): string {
  return node.value ?? node.children?.map(markdownNodeText).join('') ?? '';
}
function headingPlugin(prefix: string, documentTitle?: string) {
  return () => (tree: MarkdownNode) => {
    const first = tree.children?.[0];
    if (
      documentTitle &&
      first?.type === 'heading' &&
      first.depth === 1 &&
      markdownNodeText(first).trim() === documentTitle.trim()
    ) {
      tree.children?.shift();
    }
    const seen = new Set<string>();
    const visit = (node: MarkdownNode) => {
      if (node.type === 'heading') {
        const base =
          markdownNodeText(node)
            .toLowerCase()
            .replace(/[^\p{L}\p{N}\s_-]/gu, '')
            .replace(/\s/g, '-') || 'section';
        let slug = base;
        for (let suffix = 1; seen.has(slug); suffix++) slug = `${base}-${suffix}`;
        seen.add(slug);
        node.data = {
          ...node.data,
          hProperties: {
            ...node.data?.hProperties,
            id: `${prefix}-${slug}`,
            'data-document-anchor': slug
          }
        };
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}
export interface ResourceDocumentProps {
  markdown: string;
  /** Avoid repeating an identical H1 already displayed by the resource detail header. */
  documentTitle?: string;
  /** Caller retains authority over bundle-relative paths and image delivery. */
  components?: Components;
  children?: ReactNode;
  className?: string;
  showContents?: boolean;
  remarkPlugins?: ComponentProps<typeof ReactMarkdown>['remarkPlugins'];
}

export const ResourceDocument = memo(function ResourceDocument({
  markdown,
  documentTitle,
  components,
  children,
  className = '',
  showContents = true,
  remarkPlugins
}: ResourceDocumentProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  // React's instance id is only a DOM anchor namespace, never a persisted entity id.
  const instance = useId().replace(/:/g, '');
  const article = useRef<HTMLDivElement>(null);
  const [toc, setToc] = useState<Array<{ id: string; text: string; depth: number }>>([]);
  const plugins = useMemo(
    () => [remarkGfm, ...(remarkPlugins ?? []), headingPlugin(instance, documentTitle)],
    [remarkPlugins, instance, documentTitle]
  );
  const renderers = useMemo<Components>(
    () => ({
      pre({ node, children: fallback }) {
        const code = node?.children.find(
          (child) => child.type === 'element' && child.tagName === 'code'
        );
        if (!code || code.type !== 'element') return <pre>{fallback}</pre>;
        const content = code.children
          .map((child) => (child.type === 'text' ? child.value : ''))
          .join('');
        const classes = Array.isArray(code.properties.className) ? code.properties.className : [];
        const language = String(
          classes.find((value) => String(value).startsWith('language-')) ?? ''
        ).replace('language-', '');
        return <ResourceCodeBlock code={content.replace(/\n$/, '')} language={language} />;
      },
      a({ href, children: label }) {
        if (href?.startsWith('#')) return <a href={href}>{label}</a>;
        if (href && /^(https?:|mailto:)/i.test(href))
          return (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {label}
            </a>
          );
        return <span>{label}</span>;
      },
      img({ src, alt }) {
        // Only explicit web assets; relative assets need an authorized resolver supplied by the caller.
        return src && /^https?:\/\//i.test(src) ? (
          <img src={src} alt={alt ?? ''} loading="lazy" referrerPolicy="no-referrer" />
        ) : (
          <span>{alt ?? interfaceCopy('文档图片')}</span>
        );
      },
      ...components
    }),
    [components]
  );
  // TOC state and surrounding action updates must not parse the same Markdown again.
  const body = useMemo(
    () => (
      <ReactMarkdown remarkPlugins={plugins} components={renderers} skipHtml>
        {markdown}
      </ReactMarkdown>
    ),
    [markdown, plugins, renderers]
  );
  useEffect(() => {
    setToc(
      Array.from(
        article.current?.querySelectorAll<HTMLHeadingElement>(
          '.markdown h1, .markdown h2, .markdown h3'
        ) ?? []
      )
        .map((heading, index) => {
          if (!heading.id) {
            heading.id = `${instance}-section-${index}`;
            heading.dataset.documentAnchor = `section-${index}`;
          }
          return {
            id: heading.id,
            text: heading.textContent ?? '',
            depth: Number(heading.tagName.slice(1))
          };
        })
        .filter((item) => item.id)
    );
  }, [markdown, documentTitle, children, instance, remarkPlugins]);
  const hasContents = showContents && toc.length >= CONTENTS_MIN;
  const contents = (
    <ul className="table-of-contents table-of-contents__left-border">
      {toc.map(({ id, text, depth }) => (
        <li key={id} className={depth === 3 ? 'resource-document-toc-nested' : undefined}>
          <a className="table-of-contents__link" href={`#${id}`}>
            {text}
          </a>
        </li>
      ))}
    </ul>
  );
  return (
    <div
      className={`resource-document ${className}`}
      ref={article}
      onClick={(event) => {
        const link = (event.target as Element).closest('a');
        const href = link?.getAttribute('href');
        if (!href?.startsWith('#')) return;
        let anchor: string;
        try {
          anchor = decodeURIComponent(href.slice(1));
        } catch {
          return;
        }
        const target = Array.from(
          article.current?.querySelectorAll<HTMLElement>('[data-document-anchor]') ?? []
        ).find((heading) => heading.id === anchor || heading.dataset.documentAnchor === anchor);
        if (target) {
          event.preventDefault();
          target.scrollIntoView({ block: 'start' });
          target.tabIndex = -1;
          target.focus({ preventScroll: true });
        }
      }}
    >
      <div className={`resource-document-layout${hasContents ? ' has-toc' : ''}`}>
        {hasContents && (
          <details className="resource-document-toc resource-document-toc-mobile">
            <summary>{interfaceCopy('本页内容')}</summary>
            <nav aria-label={interfaceCopy('本页内容')}>{contents}</nav>
          </details>
        )}
        <div className="markdown">
          {body}
          {children}
        </div>
        {hasContents && (
          <aside className="resource-document-toc-desktop">
            <nav aria-label={interfaceCopy('本页内容')}>{contents}</nav>
          </aside>
        )}
      </div>
    </div>
  );
});
