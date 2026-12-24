import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  MessageActionButton,
  MessageCopyButton
} from '@keeco/components/advanced/MessageActionButton';
import {
  MessageBlockTools,
  MessageMarkdownTable
} from '@keeco/components/advanced/conversation/MessageBlockTools';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from 'react';
import { Code2, ExternalLink, ImageOff, Maximize2, Workflow } from 'lucide-react';
import { Modal } from '@keeco/components/basic';
import {
  messageAppearance,
  previewChrome,
  subscribeMessageAppearance,
  type MessageAppearance
} from './messageAppearance';
import { useThemeRevision } from '@keeco/components/basic/useThemeRevision';
import { isDiagramFenceLanguage, mermaidDefinition, renderMermaidSvg } from './mermaidDiagram';
import Prism from '@keeco/components/advanced/resourceDocument/prismRuntime';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-go';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-markdown';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-sql';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-yaml';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkLineBreakTags } from './remarkLineBreakTags';
import { AskHumanHelpCard, parseAskHumanHelpSchema } from './AskHumanHelpCard';
import { MessageFileCard } from './MessageFileCard';
import { MessageFileGroup, type GroupedFile } from './MessageFileGroup';
import { SuggestionChips } from './SuggestionChips';
import { SUGGESTIONS_FENCE_LANGUAGE, parseSuggestions } from './suggestions';
import { parseWorkComponent } from './workComponentProtocol';
import { WorkComponentView } from './WorkComponent';
import './AgentMessageContent.css';
import './MessageSurface.css';

type RichBlockKind =
  'markdown' | 'html' | 'canvas' | 'ask-human-help' | 'suggestions' | 'work-component';

interface RichMessageBlock {
  kind: RichBlockKind;
  content: string;
}

export interface AgentMessageContentProps {
  onHumanHelpResult?: (
    answer: string,
    result: import('@keeco/shared/api/types').HumanInputResult
  ) => void;
  content: string;
  className?: string;
  hideAskHumanHelp?: boolean;
  onHumanHelpSubmit?: (answer: string) => void;
  /** Durable input requests stay visible until their owner observes server acceptance. */
  keepHumanHelpUntilResolved?: boolean;
  /** Guide chips (`suggestions` fence) prefill the composer; absent handler renders them inert. */
  onSuggestionSelect?: (suggestion: string) => void;
  /** Hide model-authored guide chips, e.g. on historical turns that can no longer be continued. */
  hideSuggestions?: boolean;
}

const languageLabels: Record<string, string> = {
  bash: 'Shell',
  canvas: 'Canvas',
  css: 'CSS',
  flowchart: 'FLOWCHART',
  go: 'Go',
  html: 'HTML',
  javascript: 'JavaScript',
  js: 'JavaScript',
  json: 'JSON',
  jsx: 'JSX',
  markdown: 'Markdown',
  md: 'Markdown',
  mermaid: 'MERMAID',
  python: 'Python',
  py: 'Python',
  shell: 'Shell',
  sh: 'Shell',
  sql: 'SQL',
  svg: 'SVG',
  text: 'Text',
  ts: 'TypeScript',
  tsx: 'TSX',
  typescript: 'TypeScript',
  yaml: 'YAML',
  yml: 'YAML'
};

const prismLanguageAliases: Record<string, string> = {
  html: 'markup',
  js: 'javascript',
  md: 'markdown',
  py: 'python',
  shell: 'bash',
  sh: 'bash',
  svg: 'markup',
  text: 'plain',
  ts: 'typescript',
  yml: 'yaml'
};

function displayLanguage(language: string) {
  return languageLabels[language.toLowerCase()] ?? language.toUpperCase();
}

function useMessageAppearance() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [appearance, setAppearance] = useState(messageAppearance);
  useEffect(() => subscribeMessageAppearance(() => setAppearance(messageAppearance())), []);
  return appearance;
}

function nodeText(value: ReactNode): string {
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.map(nodeText).join('');
  if (isValidElement<{ children?: ReactNode }>(value)) return nodeText(value.props.children);
  return '';
}

function tokenLines(
  content: string | Prism.Token | Array<string | Prism.Token>,
  keys: { next: number }
): ReactNode[][] {
  if (typeof content === 'string') {
    return content.split('\n').map((line) => (line ? [line] : []));
  }
  if (Array.isArray(content)) {
    const lines: ReactNode[][] = [[]];
    for (const token of content) {
      const [first, ...rest] = tokenLines(token, keys);
      lines[lines.length - 1].push(...first);
      for (const line of rest) lines.push(line);
    }
    return lines;
  }
  const classes = [
    'token',
    content.type,
    ...(Array.isArray(content.alias) ? content.alias : [content.alias])
  ];
  return tokenLines(content.content, keys).map((line) =>
    line.length
      ? [
          <span key={keys.next++} className={classes.filter(Boolean).join(' ')}>
            {line}
          </span>
        ]
      : []
  );
}

function CodeSourceLines({ code, language }: { code: string; language: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const lines = code.split('\n');
  const prismLanguage = prismLanguageAliases[language.toLowerCase()] ?? language.toLowerCase();
  const grammar = Prism.languages[prismLanguage];
  const highlightedLines = grammar
    ? tokenLines(Prism.tokenize(code, grammar), { next: 0 })
    : undefined;
  return (
    <pre>
      <code>
        {lines.map((line, index) => (
          <span className="agent-message-code-line" key={`${index}-${line}`}>
            <span>{line ? (highlightedLines?.[index] ?? line) : '\u00a0'}</span>
          </span>
        ))}
      </code>
    </pre>
  );
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const normalized = code.replace(/\n$/, '');
  if (isDiagramFenceLanguage(language)) {
    return <DiagramBlock code={normalized} language={language} />;
  }
  return (
    <section
      className="agent-message-code keeco-message-code-block"
      aria-label={interfaceCopy('{{v0}} 代码片段', { v0: displayLanguage(language) })}
    >
      <header>
        <span>{displayLanguage(language)}</span>
        <MessageBlockTools title={displayLanguage(language)} text={normalized} />
      </header>
      <CodeSourceLines code={normalized} language={language} />
    </section>
  );
}

function DiagramPreview({
  code,
  language,
  showSource
}: {
  code: string;
  language: string;
  showSource: boolean;
}) {
  useInterfaceLanguage();
  const themeRevision = useThemeRevision();
  const appearance = useMessageAppearance();
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const definition = mermaidDefinition(language, code);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void renderMermaidSvg(definition, appearance)
      .then((next) => {
        if (cancelled) return;
        setSvg(next);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setSvg(null);
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [appearance, definition, themeRevision]);

  if (showSource) return <CodeSourceLines code={code} language={language} />;
  if (error) {
    return (
      <StatusNotice as="p" tone="error" className="agent-message-diagram-error" role="alert">
        {interfaceCopy('无法渲染图表：')}
        {error}
      </StatusNotice>
    );
  }
  if (!svg) {
    return <p className="agent-message-diagram-pending">{interfaceCopy('正在渲染图表…')}</p>;
  }
  return (
    <div
      className="agent-message-diagram-preview"
      role="img"
      aria-label={interfaceCopy('{{v0}} 图表', { v0: displayLanguage(language) })}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export function DiagramBlock({ code, language }: { code: string; language: string }) {
  useInterfaceLanguage();
  const [showSource, setShowSource] = useState(false);
  const label = displayLanguage(language);
  const sourceToggle = (
    <MessageActionButton
      aria-pressed={showSource}
      aria-label={showSource ? interfaceCopy('查看图表') : interfaceCopy('查看源码')}
      onClick={() => setShowSource((current) => !current)}
    >
      {showSource ? <Workflow size={15} aria-hidden /> : <Code2 size={15} aria-hidden />}
    </MessageActionButton>
  );
  // Each mounted preview renders its own Mermaid IDs for SVG markers and labels.
  const preview = <DiagramPreview code={code} language={language} showSource={showSource} />;
  return (
    <section
      className="agent-message-code keeco-message-code-block agent-message-diagram"
      aria-label={interfaceCopy('{{v0}} 图表', { v0: label })}
    >
      <header>
        <span>{label}</span>
        <MessageBlockTools title={label} text={code} actions={sourceToggle}>
          <div className="agent-message-content agent-message-diagram-dialog">{preview}</div>
        </MessageBlockTools>
      </header>
      {preview}
    </section>
  );
}

function MessageImage({ alt, src, title }: { alt?: string; src: string; title?: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span
        className="agent-message-image-error"
        role="img"
        aria-label={alt || interfaceCopy('图片加载失败')}
      >
        <ImageOff size={18} aria-hidden />
        <StatusNotice as="span" tone={alt ? 'info' : 'error'}>
          {alt || interfaceCopy('图片加载失败')}
        </StatusNotice>
      </span>
    );
  }
  return (
    <figure className="agent-message-image">
      <a href={src} target="_blank" rel="noreferrer noopener" title={interfaceCopy('查看原图')}>
        <img
          src={src}
          alt={alt || '消息图片'}
          title={title}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      </a>
      {alt ? <figcaption>{alt}</figcaption> : null}
    </figure>
  );
}

const attachmentHrefPrefix = '/api/self/v1/agent-attachments/download?';

function hastText(node: { type?: string; value?: string; children?: unknown[] }): string {
  if (node.type === 'text') return node.value ?? '';
  if (Array.isArray(node.children)) {
    return node.children
      .map((child) => hastText(child as { type?: string; value?: string; children?: unknown[] }))
      .join('');
  }
  return '';
}

function isAttachmentLink(
  node: unknown
): node is { properties?: Record<string, unknown>; children?: unknown[] } {
  const candidate = node as {
    type?: string;
    tagName?: string;
    properties?: Record<string, unknown>;
  };
  return (
    candidate?.type === 'element' &&
    candidate.tagName === 'a' &&
    String(candidate.properties?.href || '').startsWith(attachmentHrefPrefix)
  );
}

const markdownComponents: Components = {
  p({ node: _node, children }) {
    const hastChildren = (_node?.children ?? []) as unknown as Array<Record<string, unknown>>;
    const attachmentLinks = hastChildren.filter(isAttachmentLink);
    if (attachmentLinks.length) {
      // A reply paragraph that contains only generated files collapses into
      // one batch card instead of a stack of separate cards.
      const attachmentOnly = hastChildren.every(
        (child) =>
          isAttachmentLink(child) || (child.type === 'text' && !String(child.value ?? '').trim())
      );
      if (attachmentOnly) {
        const files: GroupedFile[] = [];
        for (const link of attachmentLinks) {
          const href = String(link.properties?.href || '');
          const query = new URLSearchParams(href.slice(href.indexOf('?') + 1));
          const attachmentId = query.get('attachmentId');
          if (attachmentId && query.size === 1) {
            files.push({
              attachmentId,
              fallbackName: hastText(link) || '文档'
            });
          }
        }
        if (files.length > 1) return <MessageFileGroup files={files} />;
      }
      return <div className="agent-message-file-paragraph">{children}</div>;
    }
    const content = Children.toArray(children);
    const imageOnly =
      content.length > 0 &&
      content.every((child) => isValidElement(child) && child.type === MessageImage);
    return imageOnly ? <>{children}</> : <p>{children}</p>;
  },
  a({ node: _node, children, href, ...props }) {
    void _node;
    // Only the exact local download route is handled; model-provided external
    // URLs must never receive the authenticated API transport.
    if (href?.startsWith(attachmentHrefPrefix)) {
      const query = new URLSearchParams(href.slice(href.indexOf('?') + 1));
      const attachmentId = query.get('attachmentId');
      if (attachmentId && query.size === 1) {
        return <MessageFileCard attachmentId={attachmentId} fallbackName={nodeText(children)} />;
      }
    }
    const external = Boolean(href && /^(https?:)?\/\//i.test(href));
    return (
      <a
        {...props}
        href={href}
        target={external ? '_blank' : undefined}
        rel={external ? 'noreferrer noopener' : undefined}
      >
        <span>{children}</span>
        {external ? <ExternalLink size={12} aria-hidden /> : null}
      </a>
    );
  },
  img({ node: _node, alt, src, title }) {
    void _node;
    if (!src) return null;
    return <MessageImage alt={alt} src={src} title={title} />;
  },
  pre({ node: _node, children }) {
    void _node;
    const child = Children.toArray(children)[0];
    if (isValidElement<{ className?: string; children?: ReactNode }>(child)) {
      const language = /language-([\w-]+)/.exec(child.props.className ?? '')?.[1] ?? 'text';
      return <CodeBlock code={nodeText(child.props.children)} language={language} />;
    }
    return <pre>{children}</pre>;
  },
  code({ node: _node, children, className, ...props }) {
    void _node;
    return (
      <code {...props} className={className}>
        {children}
      </code>
    );
  },
  table({ node: _node, children, ...props }) {
    void _node;
    return (
      <MessageMarkdownTable regionClass="agent-message-table" {...props}>
        {children}
      </MessageMarkdownTable>
    );
  }
};

function MarkdownMessage({ content }: { content: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="agent-message-markdown keeco-message-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkLineBreakTags]}
        components={markdownComponents}
        urlTransform={(url, key) => {
          if (
            key === 'src' &&
            (/^data:image\/(?:png|jpe?g|gif|webp);base64,/i.test(url) || /^blob:/i.test(url))
          ) {
            return url;
          }
          return defaultUrlTransform(url);
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

function pushMarkdownBlock(blocks: RichMessageBlock[], content: string) {
  if (!content) return;
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'markdown') {
    last.content += content;
    return;
  }
  blocks.push({ kind: 'markdown', content });
}

function looksLikeStandaloneHtml(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return false;
  const startsWithHtml =
    /^<!doctype html/i.test(trimmed) ||
    /^<(html|body|main|section|article|div|canvas|svg|table|iframe|style|script)[\s>]/i.test(
      trimmed
    );
  return startsWithHtml && /<\/[a-z][\w:-]*>\s*$/i.test(trimmed);
}

export function splitAgentMessageContent(content: string): RichMessageBlock[] {
  const trimmed = content.trim();
  if (parseAskHumanHelpSchema(trimmed)) {
    return [{ kind: 'ask-human-help', content: trimmed }];
  }
  if (looksLikeStandaloneHtml(content)) {
    return [{ kind: 'html', content: content.trim() }];
  }

  const blocks: RichMessageBlock[] = [];
  const fencePattern = /```([a-zA-Z0-9_-]+)?[^\n]*\n([\s\S]*?)```/g;
  let cursor = 0;
  let match = fencePattern.exec(content);

  while (match) {
    const start = match.index;
    const raw = match[0];
    const language = (match[1] ?? '').toLowerCase();
    const body = match[2] ?? '';
    pushMarkdownBlock(blocks, content.slice(cursor, start));

    if (language === 'html' || language === 'svg') {
      blocks.push({ kind: 'html', content: body.trim() });
    } else if (language === 'work-component' && parseWorkComponent(body.trim())) {
      blocks.push({ kind: 'work-component', content: body.trim() });
    } else if (language === 'canvas') {
      blocks.push({ kind: 'canvas', content: body.trim() });
    } else if (language === 'ask-human-help' && parseAskHumanHelpSchema(body.trim())) {
      blocks.push({ kind: 'ask-human-help', content: body.trim() });
    } else if (language === SUGGESTIONS_FENCE_LANGUAGE && parseSuggestions(body.trim())) {
      blocks.push({ kind: 'suggestions', content: body.trim() });
    } else {
      pushMarkdownBlock(blocks, raw);
    }

    cursor = start + raw.length;
    match = fencePattern.exec(content);
  }

  pushMarkdownBlock(blocks, content.slice(cursor));
  return blocks.length > 0 ? blocks : [{ kind: 'markdown', content }];
}

const framePolicy =
  "default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline'; script-src 'unsafe-inline' 'unsafe-eval'; font-src data:; connect-src 'none'; media-src data: blob: https: http:";

const previewHeadGuard = `<script>
  (() => {
    const names = ['forEach', 'map', 'filter', 'find', 'some', 'every', 'reduce'];
    for (const name of names) {
      if (typeof Array[name] !== 'function') {
        Array[name] = function (array) {
          return Array.prototype[name].apply(array, Array.prototype.slice.call(arguments, 1));
        };
      }
    }
    if (typeof HTMLCollection !== 'undefined' && typeof HTMLCollection.prototype.forEach !== 'function') {
      HTMLCollection.prototype.forEach = Array.prototype.forEach;
    }
    const pending = [];
    const flush = (text) => {
      if (!document.body) {
        pending.push(text);
        return;
      }
      let box = document.getElementById('agent-output-error');
      if (!box) {
        box = document.createElement('pre');
        box.id = 'agent-output-error';
        box.setAttribute('role', 'alert');
        box.style.cssText =
          'position:sticky;top:0;z-index:2147483647;margin:0;padding:10px 12px;color:#b42318;white-space:pre-wrap;background:#fff7ed;border-bottom:1px solid #fdba74;';
        document.body.insertBefore(box, document.body.firstChild);
      }
      box.hidden = false;
      box.textContent = text;
    };
    const show = (value) => {
      flush(value instanceof Error ? value.message : String(value ?? '预览脚本执行失败'));
    };
    document.addEventListener('DOMContentLoaded', () => {
      pending.splice(0).forEach(flush);
    });
    window.onerror = function (message, _source, _line, _column, error) {
      show(error || message);
      return false;
    };
    window.addEventListener('unhandledrejection', (event) => show(event.reason));
  })();
</script>`;

const previewHeightBridge = `<script>
  (() => {
    const report = () => {
      const height = Math.min(480, Math.ceil(Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0
      )));
      parent.postMessage({ source: 'agent-message-preview', height }, '*');
    };
    addEventListener('load', report);
    if (typeof ResizeObserver === 'function' && document.documentElement) {
      new ResizeObserver(report).observe(document.documentElement);
    }
  })();
</script>`;

function withPreviewHeadGuard(html: string) {
  if (/<head[\s>]/i.test(html))
    return html.replace(/<head([^>]*)>/i, `<head$1>${previewHeadGuard}`);
  if (/<html[\s>]/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${previewHeadGuard}</head>`);
  }
  return `${previewHeadGuard}${html}`;
}

function withPreviewHeightBridge(html: string) {
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, `${previewHeightBridge}</body>`);
  if (/<\/html>/i.test(html)) return html.replace(/<\/html>/i, `${previewHeightBridge}</html>`);
  return `${html}${previewHeightBridge}`;
}

function htmlPreviewDoc(html: string, appearance: MessageAppearance) {
  const trimmed = html.trim();
  const policy = `<meta http-equiv="Content-Security-Policy" content="${framePolicy}" />`;
  if (/<html[\s>]/i.test(trimmed)) {
    const withPolicy = /<head[\s>]/i.test(trimmed)
      ? trimmed.replace(/<head([^>]*)>/i, `<head$1>${policy}`)
      : trimmed.replace(/<html([^>]*)>/i, `<html$1><head>${policy}</head>`);
    return withPreviewHeightBridge(withPreviewHeadGuard(withPolicy));
  }
  const chrome = previewChrome(appearance);
  return withPreviewHeightBridge(
    withPreviewHeadGuard(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${policy}
    <style>
      :root { color-scheme: ${chrome.scheme}; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 20px; color: ${chrome.text}; background: ${chrome.background}; }
      img, svg, video { max-width: 100%; height: auto; }
      canvas { max-width: 100%; }
      table { width: 100%; border-spacing: 0; border-collapse: collapse; }
      th, td { padding: 8px 10px; border-bottom: 1px solid ${chrome.line}; }
      code, pre { font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace; }
    </style>
  </head>
  <body><main>${trimmed}</main></body>
</html>`)
  );
}

function scriptJsonLiteral(value: string) {
  return JSON.stringify(value).replace(/<\//g, '<\\/');
}

function canvasPreviewDoc(code: string, appearance: MessageAppearance) {
  const chrome = previewChrome(appearance);
  return withPreviewHeightBridge(
    withPreviewHeadGuard(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="${framePolicy}" />
    <style>
      :root { color-scheme: ${chrome.scheme}; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 14px; background: ${chrome.background}; }
      canvas { display: block; width: 100%; height: 300px; border-radius: 10px; background: ${chrome.soft}; }
      pre { margin: 10px 0 0; padding: 10px 12px; color: ${chrome.danger}; white-space: pre-wrap; background: ${chrome.dangerSoft}; border-radius: 8px; }
    </style>
  </head>
  <body>
    <canvas id="agent-output-canvas"></canvas>
    <pre id="agent-output-error" hidden></pre>
    <script>
      const source = ${scriptJsonLiteral(code)};
      const canvas = document.getElementById('agent-output-canvas');
      const errorBox = document.getElementById('agent-output-error');
      const show = (error) => {
        errorBox.hidden = false;
        errorBox.textContent = error instanceof Error ? error.message : String(error);
      };
      try {
        if (!canvas) throw new Error('画布节点不存在');
        const ratio = window.devicePixelRatio || 1;
        const rect = canvas.getBoundingClientRect();
        canvas.width = Math.max(1, Math.floor(rect.width * ratio));
        canvas.height = Math.max(1, Math.floor(rect.height * ratio));
        const ctx = canvas.getContext('2d');
        if (!ctx || typeof ctx.setTransform !== 'function') {
          throw new Error('无法创建画布上下文');
        }
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        window.canvas = canvas;
        window.ctx = ctx;
        new Function(source)();
      } catch (error) {
        show(error);
      }
    </script>
  </body>
</html>`)
  );
}

function RichPreviewFrame({ content, kind }: { content: string; kind: 'html' | 'canvas' }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const appearance = useMessageAppearance();
  const [open, setOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const label = 'Canvas 画布';

  useEffect(() => {
    if (!open && wasOpen.current) launcherRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  return (
    <section className={`agent-message-visual agent-message-visual-${kind}`} aria-label={label}>
      <ControlButton
        htmlType="button"
        className="agent-message-canvas-launcher"
        ref={launcherRef}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-label={interfaceCopy('打开 Canvas 画布预览')}
      >
        <Code2 size={20} aria-hidden />
        <span>{label}</span>
        <small>{interfaceCopy('点击预览')}</small>
        <Maximize2 size={16} aria-hidden />
      </ControlButton>
      {open ? (
        <Modal
          open={open}
          title={label}
          onCancel={() => {
            setOpen(false);
          }}
          footer={null}
          overlaySize="full"

          destroyOnHidden
          className="agent-message-canvas-modal"
        >
          <div
            className="agent-message-content agent-message-canvas-content"
            data-appearance={appearance}
          >
            <div className="agent-message-canvas-toolbar">
              <MessageCopyButton
                label={interfaceCopy('复制{{v0}}源码', { v0: label })}
                text={content}
              />
            </div>
            <iframe
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              srcDoc={
                kind === 'canvas'
                  ? canvasPreviewDoc(content, appearance)
                  : htmlPreviewDoc(content, appearance)
              }
              title={interfaceCopy('Canvas 画布预览')}
            />
          </div>
        </Modal>
      ) : null}
    </section>
  );
}

export function AgentMessageContent({
  content,
  className,
  hideAskHumanHelp,
  onHumanHelpSubmit,
  onHumanHelpResult,
  keepHumanHelpUntilResolved,
  onSuggestionSelect,
  hideSuggestions
}: AgentMessageContentProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const appearance = useMessageAppearance();
  const blocks = splitAgentMessageContent(content);
  return (
    <div
      className={`agent-message-content${className ? ` ${className}` : ''}`}
      data-appearance={appearance}
    >
      {blocks.map((block, index) =>
        block.kind === 'markdown' ? (
          <MarkdownMessage content={block.content} key={`${block.kind}-${index}`} />
        ) : block.kind === 'work-component' ? (
          <WorkComponentView component={parseWorkComponent(block.content)!} key={block.content} />
        ) : block.kind === 'ask-human-help' ? (
          hideAskHumanHelp ? null : (
            <AskHumanHelpCard
              key={`${block.kind}-${index}`}
              schema={parseAskHumanHelpSchema(block.content)!}
              onSubmit={onHumanHelpSubmit}
              onSubmitResult={onHumanHelpResult}
              dismissOnSubmit={!keepHumanHelpUntilResolved}
            />
          )
        ) : block.kind === 'suggestions' ? (
          hideSuggestions ? null : (
            <SuggestionChips
              key={`${block.kind}-${index}`}
              suggestions={parseSuggestions(block.content)!}
              onSelect={onSuggestionSelect}
            />
          )
        ) : (
          <RichPreviewFrame
            content={block.content}
            kind={block.kind}
            key={`${block.kind}-${index}`}
          />
        )
      )}
    </div>
  );
}
