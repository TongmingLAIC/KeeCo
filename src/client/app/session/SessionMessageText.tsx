import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import { Button, PickerPopover } from '@keeco/components/basic';
import { SessionImageGallery } from './SessionImageGallery';
import {
  articleLink,
  paragraphImages,
  rehypeSessionMedia,
  sourceEntry
} from './sessionRichMarkdown';
import { useMemo } from 'react';
import {
  AttachmentDownload,
  InlineAttachmentImage,
  SessionImage,
  SessionLinkCard,
  attachmentLinkId,
  attachmentDownloadUrl
} from './SessionMedia';
import { useRemoteSession } from './SessionAccess';
import { interfaceCopy as copy } from '../../shared/interfaceCopy';
import remarkGfm from 'remark-gfm';
import { remarkMemberTables } from './remarkMemberTables';
import { remarkLineBreakTags } from '@keeco/plugins/sessions/client/remarkLineBreakTags';
import SessionCodeBlock from './SessionCodeBlock';
import { agentVisibleText } from '../pages/agentVisibleText';

/** Block previews preserve the surrounding Markdown and never fetch link metadata. */
export default function SessionMessageText({
  text,
  deliveredFileIds,
  downloadFile,
  finalAnswer = false,
  memberReport = false,
  sourceListCards = false,
  streaming = false
}: {
  text: string;
  deliveredFileIds?: readonly string[] | undefined;
  downloadFile?: { artifactId: string; fileName?: string } | undefined;
  finalAnswer?: boolean;
  memberReport?: boolean;
  streaming?: boolean;
  sourceListCards?: boolean;
}) {
  let markdown = agentVisibleText(text, streaming);
  // Some finish-tool summaries encode a whole numbered list on a single line.
  // Only recover its Markdown boundaries, leaving ordinary escapes and code intact.
  if (finalAnswer && !/[\r\n`]/.test(markdown) && /\\n\\n1[.)] .+?\\n2[.)] /.test(markdown)) {
    markdown = markdown.replace(/\\n\\n|\\n(?=\d+[.)] )/g, (match) =>
      match === '\\n\\n' ? '\n\n' : '\n'
    );
  }
  const remote = useRemoteSession();
  const components = useMemo<Components>(
    () => ({
      pre: streaming
        ? ({ children }) => <SessionCodeBlock renderDiagrams={false}>{children}</SessionCodeBlock>
        : SessionCodeBlock,
      table: ({ children }) => (
        <div className="sess-markdown-table">
          <table>{children}</table>
        </div>
      ),
      p: ({ node, children }) => {
        const photos = paragraphImages(node);
        if (photos.length > 1)
          return (
            <SessionImageGallery
              photos={photos.map((photo) => ({ ...photo, caption: photo.caption || copy('图片') }))}
            />
          );
        const sole = node?.children.length === 1 ? node.children[0] : undefined;
        if (sole?.type === 'element') {
          if (
            sole.tagName === 'img' &&
            typeof sole.properties.src === 'string' &&
            (attachmentLinkId(sole.properties.src) || /^https?:\/\//i.test(sole.properties.src))
          ) {
            return (
              <SessionImage
                key={sole.properties.src}
                src={sole.properties.src}
                caption={String(sole.properties.alt || copy('图片'))}
              />
            );
          }
          const link = articleLink(sole);
          if (link && !sole.properties.dataSourceTitle) return <SessionLinkCard {...link} />;
        }
        return <p>{children}</p>;
      },
      li: ({ node, children, ...props }) => {
        // The brief renderer retains citation key, date and publisher in the originals list.
        const source = sourceListCards ? sourceEntry(node) : undefined;
        if (source)
          return (
            <li className="sess-source-item">
              <SessionLinkCard
                href={source.href}
                title={source.title}
                detail={[source.key, source.date, source.publisher].join(' · ')}
              />
            </li>
          );
        return <li {...props}>{children}</li>;
      },
      img: ({ src, alt }) => {
        const id = typeof src === 'string' ? attachmentLinkId(src) : undefined;
        return remote && id ? (
          <InlineAttachmentImage id={id} alt={alt ?? ''} />
        ) : (
          <img src={src} alt={alt ?? ''} loading="lazy" />
        );
      },
      a: ({ node, href, children }) => {
        if (href && typeof node?.properties.dataSourceTitle === 'string')
          return (
            <PickerPopover
              trigger="click"
              content={
                <div className="sess-citation-details">
                  <strong>{node.properties.dataSourceTitle}</strong>
                  <small>{String(node.properties.dataSourceMeta)}</small>
                  <a href={href} target="_blank" rel="noopener noreferrer">
                    {copy('打开原文')}
                  </a>
                </div>
              }
            >
              <Button type="link" inline>
                {children}
              </Button>
            </PickerPopover>
          );
        const id = attachmentLinkId(href);
        if (id)
          return (
            <AttachmentDownload
              id={id}
              {...(downloadFile?.artifactId === id && downloadFile.fileName
                ? { name: downloadFile.fileName }
                : {})}
            >
              {children}
            </AttachmentDownload>
          );
        return (
          <a
            href={href}
            target={href?.startsWith('/session') ? undefined : '_blank'}
            rel="noopener noreferrer"
          >
            {children}
          </a>
        );
      }
    }),
    [sourceListCards, remote, downloadFile, streaming]
  );
  return (
    <div className="sess-message-markdown">
      <ReactMarkdown
        urlTransform={(url, key) => {
          if (key === 'href' && deliveredFileIds?.length && /^https?:\/\//i.test(url)) {
            const parsed = URL.parse(url);
            if (parsed && !parsed.username && !parsed.password && !parsed.hash) {
              const id = attachmentLinkId(parsed.pathname + parsed.search);
              if (id && deliveredFileIds.includes(id)) return attachmentDownloadUrl(id);
            }
          }
          return defaultUrlTransform(url);
        }}
        remarkPlugins={
          memberReport && !streaming
            ? [remarkGfm, remarkLineBreakTags, remarkMemberTables]
            : [remarkGfm, remarkLineBreakTags]
        }
        rehypePlugins={[rehypeSessionMedia]}
        skipHtml
        components={components}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
