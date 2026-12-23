import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as TextButton, ContentState } from '@keeco/components/basic';
import { ChevronLeft, ChevronRight, Link2, Save, Redo2, Undo2, Code, Eye } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { invokeOffice } from '@keeco/plugins/documents/client/api/office';
import { isSourceDocumentFormat } from '@keeco/shared/domain/documentFormat';
import {
  type OfficeDocument,
  type OfficeInspectResult,
  type OfficeProposalSummary,
  type OfficeSelection
} from '@keeco/shared/api/types/office';
import type { CodeEditorFocus } from './OfficeCodeEditor';
import { OfficeProposalChanges, sourceProposalPatches } from './OfficeProposalChanges';
import './OfficeSourceEditor.css';
import { FileTabActions } from '@keeco/components/advanced/FileTabActions';
import { sourceEditorText, sourceTextSelection, sourceWindowPatch } from './sourceTextPatch';
import type { OfficeSession } from './useOfficeSession';
import { HtmlArtifactFrame } from '@keeco/components/advanced/resourceDocument/HtmlArtifactPreview';

const OfficeCodeEditor = lazy(() =>
  import('./OfficeCodeEditor').then((module) => ({ default: module.OfficeCodeEditor }))
);

interface SourceWindow {
  documentId: string;
  version: number;
  digest: string;
  start: number;
  next: number;
  total: number;
  lines: number;
  encoding: string;
  text: string;
  partial: boolean;
}

function sourceWindow(view: OfficeDocument, offset: number): SourceWindow {
  const inspect: OfficeInspectResult | undefined = view.result?.inspect;
  if (
    !isSourceDocumentFormat(view.format) ||
    !inspect ||
    typeof inspect.text !== 'string' ||
    typeof inspect.startCharacter !== 'number' ||
    typeof inspect.nextCharacter !== 'number' ||
    typeof inspect.characterCount !== 'number' ||
    typeof inspect.lineCount !== 'number' ||
    inspect.startCharacter !== offset ||
    inspect.nextCharacter > inspect.characterCount
  ) {
    throw new Error(interfaceCopy('原文窗口不完整，请重新载入文档。'));
  }
  return {
    documentId: view.documentId,
    version: view.version,
    digest: view.digest,
    start: inspect.startCharacter,
    next: inspect.nextCharacter,
    total: inspect.characterCount,
    lines: inspect.lineCount,
    encoding: inspect.encoding ?? 'utf-8',
    text: inspect.text,
    partial: Boolean(inspect.partial)
  };
}

interface Props {
  session: OfficeSession;
  actionsContainer?: HTMLElement | null;
  proposal?: OfficeProposalSummary;
  proposalIndex?: number;
  proposalTotal?: number;
  onPreviousProposal?: () => void;
  onNextProposal?: () => void;
  onConfirmProposal?: (acceptedPatchIndexes?: number[]) => void;
  onRejectProposal?: () => void;
  onSelection?: (selection: Partial<OfficeSelection>) => void;
  onReference?: (selection: Partial<OfficeSelection>) => void;
  focusRequest?: { id: string; selection: OfficeSelection; preview?: boolean };
}

export function OfficeSourceEditor({
  session,
  actionsContainer,
  proposal,
  proposalIndex = 0,
  proposalTotal = 0,
  onPreviousProposal,
  onNextProposal,
  onConfirmProposal,
  onRejectProposal,
  onSelection,
  onReference,
  focusRequest
}: Props) {
  useInterfaceLanguage();
  const document = session.document;
  const focusSequence = useRef(0);
  const [codeFocus, setCodeFocus] = useState<
    CodeEditorFocus & { documentId: string; version: number; windowStart: number }
  >();
  const [codePreview, setCodePreview] = useState<
    CodeEditorFocus & { requestId: string; windowStart: number }
  >();
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets[offsets.length - 1] ?? 0;
  const [windowView, setWindowView] = useState<SourceWindow>();
  const [draft, setDraft] = useState('');
  const [preview, setPreview] = useState(false);
  const latestDraft = useRef('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Partial<OfficeSelection>>();
  const [proposalPatchIndex, setProposalPatchIndex] = useState(0);
  const [locatePatch, setLocatePatch] = useState<{
    startCharacter: number;
    endCharacter: number;
  }>();
  const proposalPatches = sourceProposalPatches(proposal?.candidate);
  const activePatch = proposalPatches[Math.min(proposalPatchIndex, proposalPatches.length - 1)];

  useEffect(() => {
    const start = session.recoverySourceWindow?.result?.inspect?.startCharacter ?? 0;
    setOffsets(start ? [0, start] : [0]);
    setWindowView(undefined);
    setDraft('');
    setPreview(false);
    latestDraft.current = '';
  }, [document?.documentId]);

  useEffect(() => {
    setProposalPatchIndex(0);
    setLocatePatch(undefined);
  }, [proposal?.proposalId]);

  useEffect(() => {
    if (!document || !isSourceDocumentFormat(document.format)) return;
    if (
      session.dirty &&
      windowView?.documentId === document.documentId &&
      !session.sourceRebasePending
    )
      return;
    let active = true;
    const baseline = document;
    setLoading(true);
    setError('');
    const recoveryWindow = session.recoverySourceWindow;
    const read =
      recoveryWindow?.result?.inspect?.startCharacter === offset &&
      recoveryWindow.version === baseline.version
        ? Promise.resolve(recoveryWindow)
        : offset === 0
          ? Promise.resolve(baseline)
          : invokeOffice('inspect', {
              documentId: baseline.documentId,
              targetVersion: baseline.version,
              sourceOffset: offset
            });
    void read
      .then((view) => {
        if (!active) return;
        if (view.version !== baseline.version || view.digest !== baseline.digest)
          throw new Error(interfaceCopy('原文版本已变化，请刷新后继续。'));
        const next = sourceWindow(view, offset);
        session.rememberSourceWindow?.(view);
        if (session.sourceRebasePending) {
          const value = session.values['source-window'] ?? latestDraft.current;
          const patch = sourceWindowPatch(next.text, value, next.start);
          if (!session.rebaseSource(next.version, next.digest, patch ? [patch] : [], value))
            throw new Error(interfaceCopy('原文版本已变化，请重新载入后继续。'));
          setWindowView(next);
          setDraft(value);
          setSelected(undefined);
          return;
        }
        setWindowView(next);
        latestDraft.current = sourceEditorText(next.text);
        setDraft(latestDraft.current);
        setSelected(undefined);
      })
      .catch((reason) => {
        if (!active) return;
        setError(reason instanceof Error ? reason.message : interfaceCopy('原文读取失败。'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [
    document?.documentId,
    document?.version,
    document?.digest,
    offset,
    session.dirty,
    session.sourceRebasePending
  ]);

  // Draft undo/redo updates the shared file model independently of editor input.
  useEffect(() => {
    if (!windowView) return;
    latestDraft.current = session.values['source-window'] ?? sourceEditorText(windowView.text);
    setDraft(latestDraft.current);
  }, [session.values['source-window'], windowView]);

  useEffect(() => {
    const selection = focusRequest?.selection;
    if (
      !selection ||
      !windowView ||
      selection.documentId !== windowView.documentId ||
      selection.version !== windowView.version ||
      selection.digest !== windowView.digest
    )
      return;
    setPreview(false);
    if (selection.startCharacter === undefined || selection.endCharacter === undefined) return;
    if (selection.startCharacter < windowView.start || selection.endCharacter > windowView.next) {
      setOffsets(selection.startCharacter === 0 ? [0] : [0, selection.startCharacter]);
      return;
    }
    const raw = [...windowView.text];
    const start = sourceEditorText(
      raw.slice(0, selection.startCharacter - windowView.start).join('')
    ).length;
    const end = sourceEditorText(
      raw.slice(0, selection.endCharacter - windowView.start).join('')
    ).length;
    if (focusRequest?.preview) {
      setCodePreview({
        start,
        end,
        sequence: ++focusSequence.current,
        requestId: focusRequest.id,
        windowStart: windowView.start
      });
      return;
    }
    setCodeFocus({
      documentId: windowView.documentId,
      version: windowView.version,
      windowStart: windowView.start,
      start,
      end,
      sequence: ++focusSequence.current
    });
  }, [focusRequest?.id, windowView]);

  useEffect(() => {
    if (
      !locatePatch ||
      !windowView ||
      locatePatch.startCharacter < windowView.start ||
      locatePatch.startCharacter > windowView.next
    )
      return;
    const raw = [...windowView.text];
    const start = sourceEditorText(
      raw.slice(0, locatePatch.startCharacter - windowView.start).join('')
    ).length;
    const end = sourceEditorText(
      raw.slice(0, Math.min(locatePatch.endCharacter, windowView.next) - windowView.start).join('')
    ).length;
    setCodeFocus({
      documentId: windowView.documentId,
      version: windowView.version,
      windowStart: windowView.start,
      start,
      end,
      sequence: ++focusSequence.current
    });
    setLocatePatch(undefined);
  }, [locatePatch, windowView]);

  const stale = Boolean(
    windowView &&
    document &&
    (windowView.version !== document.version || windowView.digest !== document.digest)
  );
  const locked = Boolean(
    (session.busy && (session.busy !== 'transact' || windowView?.partial)) ||
    session.conflict ||
    session.uncertain ||
    session.awaitingRefresh
  );
  const proposalStale = Boolean(proposal && document && proposal.baseVersion !== document.version);
  const focusProposalPatch = () => {
    if (!activePatch) return;
    setLocatePatch(activePatch);
    if (
      !windowView ||
      activePatch.startCharacter < windowView.start ||
      activePatch.startCharacter > windowView.next
    )
      setOffsets(activePatch.startCharacter === 0 ? [0] : [0, activePatch.startCharacter]);
  };
  const update = (value: string) => {
    if (!windowView || locked) return;
    try {
      const patch = sourceWindowPatch(windowView.text, value, windowView.start);
      latestDraft.current = value;
      setDraft(value);
      session.stage('source-window', patch ? [patch] : [], value);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : interfaceCopy('无法定位这处修改。'));
    }
  };
  const select = (start: number, end: number) => {
    if (!windowView || session.dirty || locked) return;
    const range = sourceTextSelection(windowView.text, windowView.start, start, end);
    if (!range) {
      setSelected(undefined);
      onSelection?.({});
      return;
    }
    const selection = {
      startCharacter: range.startCharacter,
      endCharacter: range.endCharacter,
      label: interfaceCopy('原文选区：{{v0}}', { v0: range.text.replace(/\s+/g, ' ').slice(0, 28) })
    };
    setSelected(selection);
    onSelection?.(selection);
  };

  const actions = (
    <>
      {/\.html?$/i.test(document?.name ?? '') &&
      windowView &&
      !windowView.partial &&
      windowView.start === 0 ? (
        <TextButton
          htmlType="button"
          type="text"
          aria-label={preview ? interfaceCopy('编辑源码') : interfaceCopy('渲染网页')}
          title={preview ? interfaceCopy('编辑源码') : interfaceCopy('渲染网页')}
          onClick={() => setPreview((value) => !value)}
        >
          {preview ? <Code size={15} aria-hidden /> : <Eye size={15} aria-hidden />}
        </TextButton>
      ) : null}
      {onReference && selected ? (
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          onClick={() => selected && onReference(selected)}
          disabled={locked || session.dirty || !selected}
          type="text"
        >
          <Link2 size={14} aria-hidden /> {interfaceCopy(' 引用选区')}
        </TextButton>
      ) : null}
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('撤销')}
        title={interfaceCopy('撤销 · Ctrl/⌘ Z')}
        onClick={() => void session.undo()}
        disabled={locked || !session.canUndo}
        type="text"
      >
        <Undo2 size={15} aria-hidden />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        aria-label={interfaceCopy('重做')}
        title={interfaceCopy('重做 · Ctrl/⌘ Shift Z')}
        onClick={() => void session.redo()}
        disabled={locked || !session.canRedo}
        type="text"
      >
        <Redo2 size={15} aria-hidden />
      </TextButton>
      <TextButton
        autoInsertSpace={false}
        htmlType="button"
        className="office-source-save"
        aria-label={interfaceCopy('保存')}
        title={session.dirty ? interfaceCopy('保存 · Ctrl/⌘ S') : interfaceCopy('已保存')}
        onClick={() => void session.save()}
        disabled={locked || stale || !session.dirty}
        color="primary"
      >
        <Save size={14} aria-hidden />
      </TextButton>
    </>
  );
  return (
    <section className="office-source-editor" aria-label={interfaceCopy('文档原文编辑区')}>
      {actionsContainer !== undefined ? (
        <FileTabActions container={actionsContainer}>{actions}</FileTabActions>
      ) : (
        <header className="office-source-toolbar">{actions}</header>
      )}
      {windowView && (
        <StatusNotice
          as="span"
          tone={loading ? 'loading' : session.dirty ? 'info' : 'success'}
          className="office-source-save-status"
          role="status"
        >
          {loading
            ? interfaceCopy('正在读取原文…')
            : session.dirty
              ? interfaceCopy('修改待保存')
              : interfaceCopy('已保存')}
        </StatusNotice>
      )}
      {stale ? (
        <StatusNotice as="p" tone="error" className="office-source-warning" role="alert">
          {interfaceCopy('文档已有新版本，当前草稿仍保留。请核对后再保存。')}
        </StatusNotice>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" className="office-source-warning" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      {proposal ? (
        <aside className="office-source-proposal" aria-label={interfaceCopy('原文 AI 修改建议')}>
          <div className="office-source-proposal-heading">
            <strong>{interfaceCopy('AI 修改建议')}</strong>
            <span>
              {proposalIndex + 1} / {proposalTotal || 1}
            </span>
          </div>
          {proposalStale ? (
            <StatusNotice as="p" tone="warning" role="alert">
              {interfaceCopy('此建议基于旧版本，不能直接采纳。请重新选择范围。')}
            </StatusNotice>
          ) : null}
          {proposalPatches.length ? (
            <>
              <div className="office-source-proposal-locate">
                <TextButton
                  autoInsertSpace={false}
                  htmlType="button"
                  disabled={locked || session.dirty}
                  onClick={focusProposalPatch}
                  type="text"
                >
                  {interfaceCopy('定位第 ')}
                  {proposalPatchIndex + 1} {interfaceCopy(' 处')}
                </TextButton>
                {proposalPatches.length > 1 ? (
                  <TextButton
                    autoInsertSpace={false}
                    htmlType="button"
                    onClick={() =>
                      setProposalPatchIndex((value) => (value + 1) % proposalPatches.length)
                    }
                    type="text"
                  >
                    {interfaceCopy('下一处')}
                  </TextButton>
                ) : null}
              </div>
              <OfficeProposalChanges
                before={document?.result?.inspect}
                after={proposal.candidate}
                stale={proposalStale}
                activeSourcePatchIndex={proposalPatchIndex}
              />
            </>
          ) : (
            <StatusNotice as="p" tone="warning" role="alert">
              {interfaceCopy('候选内容缺少可核对的原文修改范围，暂不能采纳。')}
            </StatusNotice>
          )}
          <div className="office-source-proposal-actions">
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={proposalIndex === 0}
              onClick={onPreviousProposal}
              type="text"
            >
              {interfaceCopy('上一条')}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={proposalIndex >= proposalTotal - 1}
              onClick={onNextProposal}
              type="text"
            >
              {interfaceCopy('下一条')}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              disabled={locked || session.dirty}
              onClick={onRejectProposal}
              type="text"
            >
              {interfaceCopy('拒绝')}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              className="is-primary"
              disabled={locked || session.dirty || proposalStale || !proposalPatches.length}
              onClick={() => onConfirmProposal?.()}
              type="text"
            >
              {proposalPatches.length > 1 ? interfaceCopy('采纳全部') : interfaceCopy('采纳')}
            </TextButton>
            {proposalPatches.length > 1 ? (
              <TextButton
                autoInsertSpace={false}
                htmlType="button"
                disabled={locked || session.dirty || proposalStale}
                onClick={() => onConfirmProposal?.([proposalPatchIndex])}
                type="text"
              >
                {interfaceCopy('仅采纳第 ')}
                {proposalPatchIndex + 1} {interfaceCopy(' 处')}
              </TextButton>
            ) : null}
          </div>
        </aside>
      ) : null}
      {windowView ? (
        <>
          <div
            className="office-source-content"
            hidden={preview}
            aria-busy={loading || undefined}
            data-office-source-start={windowView?.start}
            data-office-source-end={windowView?.next}
          >
            <Suspense
              fallback={
                <ContentState
                  layout="fill"
                  busy
                  loadingSize={40}
                  title={interfaceCopy('正在载入文件编辑器…')}
                />
              }
            >
              <OfficeCodeEditor
                key={`${windowView.documentId}:${windowView.start}`}
                documentId={windowView.documentId}
                version={windowView.version}
                windowStart={windowView.start}
                name={document?.name ?? 'source.txt'}
                value={draft}
                readOnly={loading || locked}
                previewRange={
                  focusRequest?.preview &&
                  codePreview?.requestId === focusRequest.id &&
                  codePreview.windowStart === windowView.start
                    ? codePreview
                    : undefined
                }
                focusRange={
                  codeFocus?.documentId === windowView.documentId &&
                  codeFocus.version === windowView.version &&
                  codeFocus.windowStart === windowView.start
                    ? codeFocus
                    : undefined
                }
                onChange={update}
                onSelection={select}
              />
            </Suspense>
          </div>
          {preview && <HtmlArtifactFrame source={draft} name={document?.name ?? 'page.html'} />}
        </>
      ) : !error ? (
        <ContentState layout="fill" busy loadingSize={40} title={interfaceCopy('正在读取文件…')} />
      ) : null}
      {windowView?.partial || offsets.length > 1 ? (
        <footer className="office-source-pagination">
          <div>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              aria-label={interfaceCopy('上一段原文')}
              loading={loading && windowView && offset < windowView.start}
              disabled={locked || session.dirty || loading || offsets.length === 1}
              onClick={() => setOffsets((previous) => previous.slice(0, -1))}
              type="text"
            >
              <ChevronLeft size={15} aria-hidden /> {interfaceCopy(' 上一段')}
            </TextButton>
            <TextButton
              autoInsertSpace={false}
              htmlType="button"
              aria-label={interfaceCopy('下一段原文')}
              loading={loading && windowView && offset > windowView.start}
              disabled={locked || session.dirty || loading || !windowView || !windowView.partial}
              onClick={() => windowView && setOffsets((previous) => [...previous, windowView.next])}
              type="text"
            >
              {interfaceCopy('下一段 ')}
              <ChevronRight size={15} aria-hidden />
            </TextButton>
          </div>
        </footer>
      ) : null}
    </section>
  );
}
