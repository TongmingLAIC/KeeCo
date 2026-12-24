import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button } from '@keeco/components/basic';
import { useOfficeRevisionRequest } from './OfficeWritingFeedback';
import { Link2 } from 'lucide-react';
import { useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { wordParagraphLabel } from './OfficeWordText';
import type { DocxBlock, OfficeSelection } from '@keeco/shared/api/types/office';
import { OfficeAnnotationChrome, type OfficeCollaborationProps } from './OfficeAnnotationChrome';
import { OfficeViewActive } from './officeViewState';

// Read the browser's actual selection, including partial first/last paragraphs.
// Offsets in the Office protocol are Unicode scalars, not DOM UTF-16 offsets.
export function readWordSelection(root: HTMLElement, blocks: DocxBlock[], includeEmpty = false) {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return [];
  const range = selection.getRangeAt(0);
  const editorAt = (node: Node) =>
    (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(
      '[data-office-block] [role="textbox"]'
    );
  const first = editorAt(range.startContainer);
  const last = editorAt(range.endContainer);
  if (!first || !last || !root.contains(first) || !root.contains(last)) return [];
  const targets = new Map<string, { start: number; end: number; text: string }>();
  for (const editor of root.querySelectorAll<HTMLElement>('[data-office-block] [role="textbox"]')) {
    if (!range.intersectsNode(editor)) continue;
    const clipped = document.createRange();
    clipped.selectNodeContents(editor);
    if (editor.contains(range.startContainer))
      clipped.setStart(range.startContainer, range.startOffset);
    if (editor.contains(range.endContainer)) clipped.setEnd(range.endContainer, range.endOffset);
    const text = clipped.toString();
    if (!text && !includeEmpty) continue;
    const before = document.createRange();
    before.selectNodeContents(editor);
    before.setEnd(clipped.startContainer, clipped.startOffset);
    const start = Number(editor.dataset.officeTextStart ?? 0) + [...before.toString()].length;
    const blockId = editor.closest<HTMLElement>('[data-office-block]')!.dataset.officeBlock!;
    const previous = targets.get(blockId);
    targets.set(blockId, {
      start: previous?.start ?? start,
      end: start + [...text].length,
      text: (previous?.text ?? '') + text
    });
  }
  return [...targets].map(([blockId, value]) => ({
    blockId,
    startCharacter: value.start,
    endCharacter: value.end,
    text: value.text,
    label: `${wordParagraphLabel(blockId, blocks)} · ${value.text.slice(0, 36)}`
  }));
}

export type WordSelectionPart = ReturnType<typeof readWordSelection>[number];

/** Restore scalar endpoints after formatting replaces the editable run DOM. */
export function restoreWordSelection(
  root: HTMLElement,
  parts: Pick<WordSelectionPart, 'blockId' | 'startCharacter' | 'endCharacter'>[],
  focus = false
) {
  const point = (blockId: string, offset: number) => {
    for (const editor of root.querySelectorAll<HTMLElement>(
      '[data-office-block] [role="textbox"]'
    )) {
      if (editor.closest<HTMLElement>('[data-office-block]')?.dataset.officeBlock !== blockId)
        continue;
      let remaining = offset - Number(editor.dataset.officeTextStart ?? 0);
      if (remaining < 0 || remaining > [...(editor.textContent ?? '')].length) continue;
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        const chars = [...node.data];
        if (remaining <= chars.length)
          return { editor, node, offset: chars.slice(0, remaining).join('').length };
        remaining -= chars.length;
      }
    }
  };
  const first = parts[0],
    last = parts.at(-1);
  if (!first || !last) return false;
  const start = point(first.blockId, first.startCharacter);
  const end = point(last.blockId, last.endCharacter);
  if (!start || !end) return false;
  if (focus) start.editor.focus({ preventScroll: true });
  window.getSelection()?.setBaseAndExtent(start.node, start.offset, end.node, end.offset);
  return true;
}

type Props = OfficeCollaborationProps & {
  root: RefObject<HTMLDivElement | null>;
  blocks: DocxBlock[];
  revision: string;
  locked: boolean;
  dirty: boolean;
  onTextSelection: (parts: WordSelectionPart[]) => void;
  /** A new object opens the comment composer, the same panel Ctrl+Alt+M opens. */
  commentRequest?: object;
};

export function OfficeWordSelectionActions(props: Props) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const active = useContext(OfficeViewActive);
  const latest = useRef(props);
  latest.current = props;
  const panelOpen = useRef(false);
  const dragging = useRef(false);
  const toolbar = useRef<HTMLDivElement>(null);
  const [context, setContext] = useState<{
    targets: OfficeSelection[];
    parts: WordSelectionPart[];
    revision: string;
    left: number;
    top: number;
  }>();
  const [visible, setVisible] = useState(false);
  const [annotationRequest, setAnnotationRequest] = useState<object>();
  const focusToolbar = useRef(false);
  // The Insert menu's 批注 entry drives the same composer the Ctrl+Alt+M
  // shortcut opens, so it reuses `read` to capture the live selection first.
  const readSelection = useRef<(() => OfficeSelection[] | undefined) | undefined>(undefined);
  const consumedCommentRequest = useRef<object | undefined>(undefined);
  const dismissedSelection = useRef<string | undefined>(undefined);
  const returnToSelection = () => {
    if (props.root.current && context?.revision === props.revision) {
      dismissedSelection.current = JSON.stringify(context.parts);
      restoreWordSelection(props.root.current, context.parts, true);
    }
  };
  useLayoutEffect(() => {
    if (!active || !visible || !focusToolbar.current) return;
    focusToolbar.current = false;
    toolbar.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [active, visible, context]);
  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    let composing = false;
    let painted: Highlight | undefined;
    const clearPaint = () => {
      if (painted && CSS.highlights?.get('office-word-cross-selection') === painted)
        CSS.highlights.delete('office-word-cross-selection');
      painted = undefined;
    };
    const paint = (range: Range) => {
      clearPaint();
      if (typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && CSS.highlights) {
        painted = new Highlight(range.cloneRange());
        CSS.highlights.set('office-word-cross-selection', painted);
      }
    };
    const read = (_event?: Event, force = false) => {
      if (
        composing ||
        panelOpen.current ||
        dragging.current ||
        toolbar.current?.contains(document.activeElement)
      )
        return;
      const current = latest.current;
      const root = current.root.current;
      const parts = root ? readWordSelection(root, current.blocks) : [];
      const targets = root
        ? parts.flatMap(({ text: _text, ...target }) => {
            const selection = current.selectionForTarget?.(target);
            return selection ? [selection] : [];
          })
        : [];
      if (!parts.length) {
        if (
          root?.contains(document.activeElement) &&
          document.activeElement?.matches('[role="textbox"]')
        )
          current.onTextSelection([]);
      } else current.onTextSelection(parts);
      if (!force && dismissedSelection.current === JSON.stringify(parts)) {
        setVisible(false);
        return;
      }
      dismissedSelection.current = undefined;
      if (!targets.length) {
        clearPaint();
        setVisible(false);
        return;
      }
      const range = window.getSelection()!.getRangeAt(0);
      // Keep the target visible when focus moves into a comment or action.
      // Native single-editor selection paint disappears on textarea focus.
      paint(range);
      const rect = range.getBoundingClientRect?.() ?? root!.getBoundingClientRect();
      const bounds = root!.getBoundingClientRect();
      // Keep the action bar within the document pane, above the selected text.
      setContext({
        targets,
        parts,
        revision: current.revision,
        left: Math.max(8, Math.min(rect.left, bounds.right - 208, window.innerWidth - 216)),
        top: Math.max(bounds.top + 8, rect.top - 44)
      });
      setVisible(true);
      return targets;
    };
    let dragAnchor: { node: Node; offset: number; editor: Element } | undefined;
    let dragFocus: { node: Node; offset: number } | undefined;
    const point = (x: number, y: number) => {
      const range = document.caretRangeFromPoint?.(x, y);
      if (!range) return;
      const node = range.startContainer;
      const editor = (node instanceof Element ? node : node.parentElement)?.closest(
        '[data-office-block] [role="textbox"]'
      );
      if (editor && latest.current.root.current?.contains(editor))
        return { node, offset: range.startOffset, editor };
    };
    const extendDrag = () => {
      if (dragAnchor && dragFocus) {
        window
          .getSelection()
          ?.setBaseAndExtent(dragAnchor.node, dragAnchor.offset, dragFocus.node, dragFocus.offset);
        const range = window.getSelection()?.getRangeAt(0);
        if (range) paint(range);
      }
    };
    const down = (event: PointerEvent) => {
      if (
        !(event.target instanceof Node) ||
        panelOpen.current ||
        toolbar.current?.contains(event.target)
      )
        return;
      setVisible(false);
      dismissedSelection.current = undefined;
      clearPaint();
      dragging.current = Boolean(latest.current.root.current?.contains(event.target));
      dragAnchor =
        dragging.current && event.button === 0 ? point(event.clientX, event.clientY) : undefined;
      dragFocus = undefined;
    };
    // Native selection stops at each contenteditable boundary. Continue the same
    // drag through adjacent text editors without introducing paragraph handles.
    const move = (event: MouseEvent) => {
      if (!dragging.current || !dragAnchor || event.buttons !== 1) return;
      const focus = point(event.clientX, event.clientY);
      if (!focus || (focus.editor === dragAnchor.editor && !dragFocus)) return;
      event.preventDefault();
      dragFocus = focus;
      extendDrag();
    };
    const up = () => {
      const wasDragging = dragging.current;
      extendDrag();
      dragAnchor = undefined;
      dragFocus = undefined;
      dragging.current = false;
      if (wasDragging) read();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !panelOpen.current) setVisible(false);
    };
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        composing ||
        panelOpen.current ||
        !(event.target instanceof Element) ||
        !latest.current.root.current?.contains(event.target) ||
        !event.target.closest('[data-office-block] [role="textbox"]')
      )
        return;
      const comment =
        event.altKey &&
        !event.shiftKey &&
        ((event.ctrlKey && !event.metaKey && event.code === 'KeyM') ||
          (event.metaKey && !event.ctrlKey && event.code === 'KeyA'));
      const actions =
        event.key === 'F10' && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
      if (!comment && !actions) return;
      const targets = read(undefined, true);
      if (!targets?.length || (comment && targets.length > 16)) return;
      event.preventDefault();
      event.stopPropagation();
      if (comment) setAnnotationRequest({});
      else focusToolbar.current = true;
    };
    const scroll = (event: Event) => {
      if (
        event.target instanceof Node &&
        latest.current.root.current?.contains(event.target) &&
        !panelOpen.current
      )
        setVisible(false);
    };
    const resize = () => {
      if (!panelOpen.current) setVisible(false);
    };
    const copy = (event: ClipboardEvent) => {
      const root = latest.current.root.current;
      const ranges = root ? readWordSelection(root, latest.current.blocks) : [];
      if (ranges.length > 1 && event.clipboardData) {
        event.preventDefault();
        event.clipboardData.setData('text/plain', ranges.map((range) => range.text).join('\n'));
      }
    };
    const compositionStart = (event: CompositionEvent) => {
      if (!(event.target instanceof Node) || !latest.current.root.current?.contains(event.target))
        return;
      composing = true;
      setVisible(false);
      clearPaint();
    };
    const compositionEnd = () => {
      composing = false;
    };
    readSelection.current = () => read(undefined, true);
    document.addEventListener('compositionstart', compositionStart, true);
    document.addEventListener('compositionend', compositionEnd, true);
    document.addEventListener('copy', copy);
    document.addEventListener('selectionchange', read);
    document.addEventListener('pointerdown', down);
    document.addEventListener('pointerup', up);
    document.addEventListener('mousemove', move);
    document.addEventListener('keyup', key);
    document.addEventListener('keydown', shortcut);
    document.addEventListener('scroll', scroll, true);
    window.addEventListener('resize', resize);
    return () => {
      clearPaint();
      document.removeEventListener('compositionstart', compositionStart, true);
      document.removeEventListener('compositionend', compositionEnd, true);
      document.removeEventListener('copy', copy);
      document.removeEventListener('selectionchange', read);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('mousemove', move);
      document.removeEventListener('keyup', key);
      document.removeEventListener('keydown', shortcut);
      document.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', resize);
    };
  }, [active]);
  useEffect(() => {
    setVisible(false);
  }, [props.revision, props.dirty]);
  useEffect(() => {
    const request = props.commentRequest;
    if (!request || consumedCommentRequest.current === request || !active) return;
    consumedCommentRequest.current = request;
    // Capture the live selection before the composer mounts; without a
    // selection the panel has no target and would open empty.
    if (readSelection.current?.()?.length) setAnnotationRequest({});
  }, [props.commentRequest, active]);
  const targets =
    context?.targets.flatMap((captured) => {
      const target = props.selectionForTarget?.({
        blockId: captured.blockId,
        startCharacter: captured.startCharacter,
        endCharacter: captured.endCharacter,
        label: captured.label
      });
      return target ? [target] : [];
    }) ?? [];
  const target = targets[0];
  const quote = useOfficeRevisionRequest(target?.documentId);
  const blocked = props.locked || props.dirty || context?.revision !== props.revision;
  return createPortal(
    <div
      ref={toolbar}
      hidden={!visible || !active}
      className="office-word-selection-actions"
      role="toolbar"
      aria-label={interfaceCopy('选中文字操作')}
      aria-keyshortcuts="Shift+F10"
      style={{ left: context?.left, top: context?.top }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          returnToSelection();
          setVisible(false);
        } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
          const buttons = Array.from(
            toolbar.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []
          );
          const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (index < 0 || !buttons.length) return;
          event.preventDefault();
          const next =
            event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? buttons.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
          buttons[next]?.focus();
        }
      }}
      onMouseDown={(event) => {
        if (event.target instanceof Node && toolbar.current?.contains(event.target))
          event.preventDefault();
      }}
    >
      {quote || props.onReferenceSelection || props.onReferenceSelections ? (
        <Button
          type="text"
          disabled={
            blocked ||
            !context ||
            (!quote &&
              (context.targets.length > 16 ||
                (context.targets.length > 1 && !props.onReferenceSelections)))
          }
          title={props.dirty ? interfaceCopy('请先保存文档，再引用选中文字') : undefined}
          onClick={() => {
            if (!context || blocked) return;
            if (quote) {
              quote(targets, context.parts.map((part) => part.text).join('\n'));
            } else if (context.targets.length === 1 && props.onReferenceSelection)
              props.onReferenceSelection(context.targets[0]!, []);
            else props.onReferenceSelections?.(context.targets);
            setVisible(false);
          }}
        >
          <Link2 size={14} aria-hidden />
          {quote
            ? interfaceCopy('让智能体修改')
            : context && context.targets.length > 1
              ? interfaceCopy('引用 {{v0}} 段', { v0: context.targets.length })
              : interfaceCopy('引用选中文字')}
        </Button>
      ) : null}
      <OfficeAnnotationChrome
        target={target}
        openRequest={annotationRequest}
        onReturnFocus={returnToSelection}
        keyShortcuts="Control+Alt+M Meta+Alt+A"
        targets={targets}
        disabled={!target || targets.length > 16}
        active={active}
        annotations={props.annotations}
        submittedAnnotationIds={props.submittedAnnotationIds}
        proposalReviewScopes={props.proposalReviewScopes}
        locked={blocked}
        blockedReason={props.dirty ? '请先保存文档，再保存或引用批注。草稿会保留。' : undefined}
        onAdd={props.onAddAnnotation}
        onUpdate={props.onUpdateAnnotation}
        onRebind={props.onRebindAnnotation}
        onDelete={props.onDeleteAnnotation}
        onReference={props.onReferenceSelection}
        onReferenceSelections={props.onReferenceSelections}
        onPanelChange={(open) => {
          panelOpen.current = open;
          if (!open) setVisible(false);
        }}
      />
    </div>,
    document.body
  );
}
