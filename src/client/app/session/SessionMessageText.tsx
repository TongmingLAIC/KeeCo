import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from 'react-markdown';
import { Button, PickerPopover } from '@keeco/components/basic';
import { SessionImageGallery } from './SessionImageGallery';
import {
  articleLink,
  paragraphImages,
  rehypeSessionMedia,
  sourceEntry
} from './sessionRichMarkdown';
import { Fragment, memo, useCallback, useMemo, useRef } from 'react';
import {
  AttachmentDownload,
  InlineAttachmentImage,
  SessionImage,
  SessionLinkCard,
  attachmentLinkId,
  attachmentDownloadUrl
} from './SessionMedia';
import { useRemoteSession } from './SessionAccess';
import { interfaceCopy as copy, useInterfaceLanguage } from '../../shared/interfaceCopy';
import remarkGfm from 'remark-gfm';
import { remarkAttentionSources } from '@keeco/shared/attentionSourceText';
import { remarkMemberTables } from './remarkMemberTables';
import { remarkLineBreakTags } from '@keeco/plugins/sessions/client/remarkLineBreakTags';
import SessionCodeBlock from './SessionCodeBlock';
import { agentVisibleText } from '../pages/agentVisibleText';
import type { ProjectFileAction } from './TurnProjectFiles';
import {
  createStreamingMarkdownSplitState,
  splitStreamingMarkdown,
  type StreamingMarkdownSplitState
} from './streamingMarkdownBlocks';

const REMARK_PLUGINS_DEFAULT: NonNullable<Options['remarkPlugins']> = [
  remarkGfm,
  remarkLineBreakTags
];
const REMARK_PLUGINS_MEMBER_REPORT: NonNullable<Options['remarkPlugins']> = [
  remarkGfm,
  remarkLineBreakTags,
  remarkMemberTables
];
const REHYPE_PLUGINS: NonNullable<Options['rehypePlugins']> = [rehypeSessionMedia];

interface SessionMessageTextProps {
  text: string;
  deliveredFileIds?: readonly string[] | undefined;
  downloadFile?: { artifactId: string; fileName?: string } | undefined;
  finalAnswer?: boolean;
  memberReport?: boolean;
  projectFileAction?: ProjectFileAction | undefined;
  streaming?: boolean;
  sourceListCards?: boolean;
  attentionSources?: boolean;
}

function sameStringArray(left?: readonly string[], right?: readonly string[]): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

const MemoMarkdownChunk = memo(function MemoMarkdownChunk({
  markdown,
  streaming = false,
  urlTransform,
  remarkPlugins,
  components
}: {
  markdown: string;
  streaming?: boolean;
  urlTransform: NonNullable<Options['urlTransform']>;
  remarkPlugins: NonNullable<Options['remarkPlugins']>;
  components: Components;
}) {
  // Only bypass Markdown for unambiguous literal tails. Parse again as soon as
  // formatting, an autolink, or a possible closing fence arrives.
  if (streaming && !markdown.includes('\0')) {
    if (/^\p{L}/u.test(markdown) && !/[\r\n\t\\`*_~<[&@]|www\.|:\/\//i.test(markdown)) {
      let end = markdown.length;
      while (markdown[end - 1] === ' ') end--;
      return <p>{markdown.slice(0, end)}</p>;
    }
    const fence = /^```([\w+-]*)\n/.exec(markdown);
    if (fence && !markdown.includes('\r') && !markdown.includes('```', fence[0].length)) {
      const code = markdown.slice(fence[0].length);
      if (code && code !== '\n')
        return (
          <SessionCodeBlock renderDiagrams={false}>
            <code className={fence[1] ? 'language-' + fence[1] : undefined}>
              {code.endsWith('\n') ? code : code + '\n'}
            </code>
          </SessionCodeBlock>
        );
    }
  }
  return (
    <ReactMarkdown
      urlTransform={urlTransform}
      remarkPlugins={remarkPlugins}
      rehypePlugins={REHYPE_PLUGINS}
      skipHtml
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
});

/** Block previews preserve the surrounding Markdown and never fetch link metadata. */
function SessionMessageText({
  text,
  deliveredFileIds,
  downloadFile,
  finalAnswer = false,
  memberReport = false,
  attentionSources = false,
  projectFileAction,
  sourceListCards = false,
  streaming = false
}: SessionMessageTextProps) {
  let markdown = agentVisibleText(text, streaming);
  // Some finish-tool summaries encode a whole numbered list on a single line.
  // Only recover its Markdown boundaries, leaving ordinary escapes and code intact.
  if (finalAnswer && !/[\r\n`]/.test(markdown) && /\\n\\n1[.)] .+?\\n2[.)] /.test(markdown)) {
    markdown = markdown.replace(/\\n\\n|\\n(?=\d+[.)] )/g, (match) =>
      match === '\\n\\n' ? '\n\n' : '\n'
    );
  }
  const language = useInterfaceLanguage();
  const remote = useRemoteSession();
  const components = useMemo<Components>(
    () => ({
      pre: streaming
        ? ({ children }) => <SessionCodeBlock renderDiagrams={false}>{children}</SessionCodeBlock>
        : SessionCodeBlock,
      code: ({ node, children, ...props }) => {
        const open =
          node?.properties.dataInlineCode === true && typeof children === 'string'
            ? projectFileAction?.(children)
            : undefined;
        return (
          <code className={props.className}>
            {open ? (
              <Button
                className="sess-project-file-reference"
                title={copy('打开文件内容', {}, language)}
                onClick={open}
              >
                {children}
              </Button>
            ) : (
              children
            )}
          </code>
        );
      },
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
              photos={photos.map((photo) => ({
                ...photo,
                caption: photo.caption || copy('图片', {}, language)
              }))}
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
                caption={String(sole.properties.alt || copy('图片', {}, language))}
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
                    {copy('打开原文', {}, language)}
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
    [sourceListCards, remote, downloadFile, streaming, language, projectFileAction]
  );
  const urlTransform = useCallback<NonNullable<Options['urlTransform']>>(
    (url, key) => {
      if (key === 'href' && deliveredFileIds?.length && /^https?:\/\//i.test(url)) {
        const parsed = URL.parse(url);
        if (parsed && !parsed.username && !parsed.password && !parsed.hash) {
          const id = attachmentLinkId(parsed.pathname + parsed.search);
          if (id && deliveredFileIds.includes(id)) return attachmentDownloadUrl(id);
        }
      }
      return defaultUrlTransform(url);
    },
    [deliveredFileIds]
  );
  const remarkPlugins = useMemo(() => {
    const base = memberReport && !streaming ? REMARK_PLUGINS_MEMBER_REPORT : REMARK_PLUGINS_DEFAULT;
    return attentionSources ? [...base, remarkAttentionSources] : base;
  }, [memberReport, streaming, attentionSources]);
  const splitStateRef = useRef<StreamingMarkdownSplitState | null>(null);
  if (!streaming) {
    splitStateRef.current = null;
  }
  const { chunks, tail } = streaming
    ? splitStreamingMarkdown(
        markdown,
        (splitStateRef.current ??= createStreamingMarkdownSplitState())
      )
    : { chunks: [] as readonly string[], tail: markdown };
  return (
    <div className="sess-message-markdown">
      {chunks.map((chunk, index) => (
        <Fragment key={index}>
          {index > 0 ? '\n' : null}
          <MemoMarkdownChunk
            markdown={chunk}
            urlTransform={urlTransform}
            remarkPlugins={remarkPlugins}
            components={components}
          />
        </Fragment>
      ))}
      {tail || !chunks.length ? (
        <Fragment key={chunks.length}>
          {chunks.length > 0 ? '\n' : null}
          <MemoMarkdownChunk
            markdown={tail}
            streaming={streaming}
            urlTransform={urlTransform}
            remarkPlugins={remarkPlugins}
            components={components}
          />
        </Fragment>
      ) : null}
    </div>
  );
}

export default memo(
  SessionMessageText,
  (prev, next) =>
    prev.text === next.text &&
    prev.finalAnswer === next.finalAnswer &&
    prev.memberReport === next.memberReport &&
    prev.attentionSources === next.attentionSources &&
    prev.sourceListCards === next.sourceListCards &&
    prev.projectFileAction === next.projectFileAction &&
    prev.streaming === next.streaming &&
    prev.downloadFile?.artifactId === next.downloadFile?.artifactId &&
    prev.downloadFile?.fileName === next.downloadFile?.fileName &&
    sameStringArray(prev.deliveredFileIds, next.deliveredFileIds)
);
