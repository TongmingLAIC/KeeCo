import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import './MemoryDocument.css';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ContentState } from '@keeco/components/basic/ContentState';
import { Button as ControlButton, IconButton, UnifiedSearchInput } from '@keeco/components/basic';
import { MultilineInput } from '@keeco/components/basic/TextFields';
import { useDeferredValue, useEffect, useRef, useState, type ReactNode } from 'react';
import { Modal, Switch } from '@keeco/components/basic';
import { ChevronLeft, NotebookText, Pencil, Plus } from 'lucide-react';
import { memoryKindLabel, memoryWritingHint, scopedMemorySections } from './sections';
import { toString } from 'mdast-util-to-string';
import type { Root, Heading } from 'mdast';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { MemoryDocumentView, SaveProjectMemory, MemoryScopeRef } from '@keeco/contracts';
import { MemoryReview } from './MemoryReview';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { projectMessage } from './errors';

/** Filter rendered Markdown blocks and keep their heading context and link definitions. */
function matchingBlocks(keyword: string, matchedBlock = false) {
  return (tree: Root) => {
    const headings: Heading[] = [];
    const visible = new Set<Root['children'][number]>();
    const matches = (node: Root['children'][number]) =>
      toString(node).toLocaleLowerCase().includes(keyword);
    for (const node of tree.children) {
      if (node.type === 'definition' || node.type === 'footnoteDefinition') continue;
      if (node.type === 'heading') {
        while (headings.length && headings[headings.length - 1]!.depth >= node.depth)
          headings.pop();
        headings.push(node);
      }
      if (matches(node) || headings.some(matches)) {
        headings.forEach((heading) => visible.add(heading));
        visible.add(node);
      }
    }
    tree.children =
      visible.size || matchedBlock
        ? tree.children.filter(
            (node) =>
              visible.has(node) || node.type === 'definition' || node.type === 'footnoteDefinition'
          )
        : [
            {
              type: 'paragraph',
              children: [{ type: 'text', value: interfaceCopy('没有匹配的记忆') }]
            }
          ];
  };
}

export interface MemoryDocumentBlocks<Draft extends { remove?: boolean }> {
  render(
    text: string,
    keyword: string,
    active: boolean,
    edit: (draft: Draft) => void
  ): {
    body: string;
    matched: boolean;
    content: ReactNode;
  };
  patch(text: string, draft: Draft): string | undefined;
  rebase(draft: Draft, text: string, latest: string): Draft | undefined;
  title(draft: Draft): string;
  fields(
    value: Draft,
    disabled: boolean,
    invalid: boolean,
    change: (draft: Draft) => void
  ): ReactNode;
  conflict(rebased: boolean): string;
}

/** Shared editor for the existing five Markdown memory scopes. */
export function MemoryDocument<Draft extends { remove?: boolean }>({
  blocks,
  label,
  active,
  onBrowse,
  onBack,
  ownerLabel,
  actions,
  scope,
  read,
  write
}: {
  blocks?: MemoryDocumentBlocks<Draft> | undefined;
  label: string;
  active: boolean;
  onBrowse?: () => void;
  onBack?: () => void;
  ownerLabel?: string;
  actions?: ReactNode;
  scope?: MemoryScopeRef;
  read: () => Promise<MemoryDocumentView>;
  write: (input: SaveProjectMemory & { private: boolean }) => Promise<unknown>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const keyword = useDeferredValue(search.trim().toLocaleLowerCase());
  const [document, setDocument] = useState<MemoryDocumentView>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [editor, setEditor] = useState<MemoryDocumentView>();
  const [draft, setDraft] = useState<Draft>();
  const [saveError, setSaveError] = useState('');
  const [latest, setLatest] = useState<MemoryDocumentView>();
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const command = useRef('');
  const hasContent = Boolean(document?.memory.text.trim());
  const sections = document && blocks?.render(document.memory.text, keyword, active, edit);
  const draftText =
    draft && editor ? blocks?.patch(editor.memory.text, draft) : editor?.memory.text;
  const rebased =
    draft && editor && latest
      ? blocks?.rebase(draft, editor.memory.text, latest.memory.text)
      : undefined;
  const ScopeGlyph =
    scopedMemorySections.find((item) => item.value === scope?.kind)?.icon ?? NotebookText;
  const Title = onBack ? 'h1' : 'h2';
  const titleRef = useRef<HTMLHeadingElement>(null);
  const standalone = Boolean(onBack);
  const mobileTitle = useRef<HTMLSpanElement>(null);
  const { hoisted, chrome } = useMobilePageChrome(
    {
      title: (
        <span ref={mobileTitle} tabIndex={-1}>
          {ownerLabel ?? label}
        </span>
      ),
      back: onBack ? { onBack, label: interfaceCopy('返回列表') } : undefined
    },
    standalone
  );
  useEffect(() => {
    if (standalone) (mobileTitle.current ?? titleRef.current)?.focus({ preventScroll: true });
  }, [standalone]);
  useEffect(() => {
    let current = true;
    setError('');
    setDocument(undefined);
    void read()
      .then((result) => {
        if (current) setDocument(result);
      })
      .catch((cause) => {
        if (current) setError(projectMessage(cause));
      });
    return () => {
      current = false;
    };
  }, [read, retry]);
  function edit(draft?: Draft) {
    if (!document) return;
    command.current = createClientIdempotencyKey('memory');
    setDraft(draft);
    setSaveError('');
    setLatest(undefined);
    setEditor(document);
  }
  function change(changes: Partial<MemoryDocumentView>) {
    command.current = createClientIdempotencyKey('memory');
    setEditor((value) => (value ? { ...value, ...changes } : value));
  }
  async function save() {
    if (!editor || !active || working.current || draftText === undefined) return;
    working.current = true;
    setBusy(true);
    setSaveError('');
    try {
      await write({
        commandId: command.current,
        expectedRevision: editor.revision,
        memory: { text: draftText },
        enabled: editor.enabled,
        private: editor.private
      });
      setEditor(undefined);
      setRetry((value) => value + 1);
    } catch (cause) {
      setSaveError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  async function compareLatest() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      setLatest(await read());
    } catch (cause) {
      setSaveError(projectMessage(cause));
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  return (
    <section
      className={`memory-section memory-document${standalone ? ' is-standalone' : ''}`}
      aria-label={label}
    >
      {chrome}
      <header className="memory-heading">
        {!hoisted && onBack && (
          <IconButton
            label={interfaceCopy('返回列表')}
            icon={<ChevronLeft size={20} />}
            onClick={onBack}
          />
        )}
        <div className="memory-heading-copy">
          {!hoisted && (
            <Title ref={titleRef} tabIndex={onBack ? -1 : undefined}>
              {ownerLabel ?? label}
            </Title>
          )}
          <p className="memory-muted">
            <ScopeGlyph size={16} aria-hidden />
            {[
              scope && memoryKindLabel(scope.kind),
              !active && interfaceCopy('只读'),
              document && hasContent && interfaceCopy(document.enabled ? '用于会话' : '已停用'),
              // The recall preview and call records mark a private memory with
              // "私密"; the document header must keep that fact too.
              document?.private && interfaceCopy('私密'),
              document?.updatedAt &&
                interfaceCopy('更新于 ') +
                  new Date(document.updatedAt).toLocaleDateString(interfaceLocale(), {
                    dateStyle: 'medium'
                  })
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        {active && document && !error && (
          <ControlButton
            type="primary"
            icon={hasContent ? <Pencil size={16} /> : <Plus size={16} />}
            onClick={() => edit()}
          >
            {interfaceCopy(hasContent ? '编辑记忆' : '添加记忆')}
          </ControlButton>
        )}
      </header>
      {error ? (
        <ContentState
          tone="error"
          title={error}
          actions={
            <ControlButton type="primary" onClick={() => setRetry((v) => v + 1)}>
              {interfaceCopy('重试')}
            </ControlButton>
          }
        />
      ) : !document ? (
        <ContentState busy title={interfaceCopy('读取记忆…')} />
      ) : (
        <>
          {standalone && (
            <div className="memory-content-head">
              <h2>{interfaceCopy('记忆正文')}</h2>
              {hasContent && (
                <UnifiedSearchInput
                  type="search"
                  aria-label={interfaceCopy('搜索记忆')}
                  placeholder={interfaceCopy('搜索记忆')}
                  allowClear
                  inputRef={searchInput}
                  value={search}
                  onChange={setSearch}
                />
              )}
            </div>
          )}
          {!hasContent && (
            <StatusNotice as="p" tone="info" className="memory-empty">
              {active && scope
                ? memoryWritingHint(scope.kind)
                : interfaceCopy('还没有{{v0}}', { v0: label })}
            </StatusNotice>
          )}
          {hasContent && (
            <div className={'memory-document-body' + (onBrowse ? ' is-preview' : '')}>
              {keyword && (
                <div className="memory-search-status">
                  <h3>{interfaceCopy('匹配内容')}</h3>
                  <ControlButton
                    type="text"
                    onClick={() => {
                      setSearch('');
                      searchInput.current?.focus();
                    }}
                  >
                    {interfaceCopy('清除搜索')}
                  </ControlButton>
                </div>
              )}
              <ReactMarkdown
                remarkPlugins={
                  keyword ? [remarkGfm, [matchingBlocks, keyword, sections?.matched]] : [remarkGfm]
                }
                skipHtml
              >
                {sections?.body ?? document.memory.text}
              </ReactMarkdown>
            </div>
          )}
          {sections?.content}
          {!onBrowse && (hasContent || document.revision > 0) && (
            <div className="memory-actions">
              {hasContent && actions}
              {scope && (
                <MemoryReview
                  scope={scope}
                  label={ownerLabel ?? label}
                  document={document}
                  active={active}
                  review={(base, text) => {
                    command.current = createClientIdempotencyKey('memory');
                    setDraft(undefined);
                    setSaveError('');
                    setLatest(undefined);
                    setEditor({ ...base, memory: { text } });
                  }}
                />
              )}
            </div>
          )}
          {onBrowse && (
            <ControlButton type="link" onClick={onBrowse}>
              {interfaceCopy('查看记忆')}
            </ControlButton>
          )}
        </>
      )}
      <Modal
        open={Boolean(editor)}
        title={
          draft && blocks
            ? blocks.title(draft)
            : interfaceCopy(hasContent ? '编辑{{v0}}' : '添加{{v0}}', { v0: label })
        }
        okText={interfaceCopy(draft?.remove ? '移除' : '保存')}
        cancelText={interfaceCopy('取消')}
        confirmLoading={busy}
        onCancel={() => {
          if (!working.current) setEditor(undefined);
        }}
        onOk={() => void save()}
        closable={!busy}
        mask={{ closable: !busy }}
        keyboard={!busy}
        okButtonProps={{
          danger: Boolean(draft?.remove),
          disabled: !active || draftText === undefined || (!hasContent && !draftText.trim())
        }}
        overlaySize={standalone ? 'wide' : 'standard'}
        cancelButtonProps={{ variant: 'outlined' }}
      >
        {editor ? (
          <div className="memory-form">
            {ownerLabel && <p className="memory-muted">{ownerLabel}</p>}
            {draft && blocks ? (
              blocks.fields(draft, busy || !active, draftText === undefined, (value) => {
                command.current = createClientIdempotencyKey('memory');
                setDraft(value);
              })
            ) : (
              <label>
                {interfaceCopy('记忆正文')}
                <MultilineInput
                  autoFocus
                  rows={10}
                  maxLength={1_000_000}
                  value={editor.memory.text}
                  disabled={busy || !active}
                  onChange={(e) => change({ memory: { text: e.target.value } })}
                  placeholder={
                    scope
                      ? memoryWritingHint(scope.kind)
                      : interfaceCopy('写下需要记住的偏好、事实或约定')
                  }
                />
              </label>
            )}
            {standalone && editor.revision > 0 && (
              <div className="memory-document-version">
                {interfaceCopy('当前版本')}
                <span>#{editor.revision}</span>
              </div>
            )}
            {!draft && (
              <div className="memory-document-enabled">
                <Switch
                  aria-label={interfaceCopy('启用{{v0}}', { v0: label })}
                  checked={editor.enabled}
                  disabled={busy || !active}
                  onChange={(enabled) => change({ enabled })}
                />
                <span>{interfaceCopy('用于会话')}</span>
              </div>
            )}
            {saveError ? (
              <StatusNotice as="p" tone="error" role="alert">
                {saveError}
              </StatusNotice>
            ) : null}
            {saveError ? (
              <ControlButton type="text" disabled={busy} onClick={() => void compareLatest()}>
                {interfaceCopy('对照最新版本')}
              </ControlButton>
            ) : null}
            {latest ? (
              <section aria-label={interfaceCopy('最新版本')}>
                <h2>
                  {interfaceCopy('最新版本')} · #{latest.revision}
                </h2>
                <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                  {latest.memory.text}
                </pre>
                <p>
                  {draft && blocks
                    ? blocks.conflict(!!rebased)
                    : interfaceCopy('草稿正文保留。请合并最新内容后保存。')}
                </p>
                <ControlButton
                  type="text"
                  disabled={busy || !active || Boolean(draft && !rebased)}
                  onClick={() => {
                    command.current = createClientIdempotencyKey('memory');
                    setDraft(rebased);
                    setEditor(draft ? latest : { ...latest, memory: editor.memory });
                    setLatest(undefined);
                    setSaveError('');
                  }}
                >
                  {interfaceCopy('基于最新版本继续编辑')}
                </ControlButton>
              </section>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </section>
  );
}
