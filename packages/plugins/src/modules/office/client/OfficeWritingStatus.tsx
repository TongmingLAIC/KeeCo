import { useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowDownToLine, Pause, PenLine } from 'lucide-react';
import { Button } from '@keeco/components/basic';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { officeLatestGenerationPage, officeVisibleSlides } from './officeGeneration';
import { OfficeViewActive } from './officeViewState';

interface Position {
  label: string;
  blockId?: string;
  slideId?: string;
  sheetId?: string;
  cell?: string;
}

function changedPosition(
  view: OfficeDocument,
  previous: Map<string, string>,
  current: Map<string, string>
): Position | undefined {
  const inspect = view.result?.inspect;
  const changed = (key: string, content: string) => {
    current.set(key, content);
    return previous.get(key) !== content;
  };
  let last: Position | undefined;
  if (view.format === 'docx') {
    let label = '';
    for (const block of inspect?.blocks ?? []) {
      if (
        block.outlineLevel !== undefined
          ? block.outlineLevel < 9
          : /^(Title|Heading[1-6])$/i.test(block.style ?? '')
      )
        label = block.text ?? '';
      if (block.type !== 'table' && block.text && changed(block.blockId, block.text))
        last = { label, blockId: block.blockId };
    }
  } else if (view.format === 'xlsx') {
    for (const sheet of inspect?.sheets ?? []) {
      if (sheet.visibility) continue;
      for (const cell of sheet.cells) {
        if (
          changed(
            sheet.sheetId + ':' + cell.cell,
            JSON.stringify([cell.formula, cell.rawValue ?? cell.value, cell.format])
          )
        )
          last = { label: sheet.name + ' · ' + cell.cell, sheetId: sheet.sheetId, cell: cell.cell };
      }
    }
  } else if (view.format === 'pptx') {
    const page = view.generation && officeLatestGenerationPage(view.generation)?.page;
    const slides = officeVisibleSlides(view);
    for (const [index, slide] of slides.entries()) {
      if (changed(slide.slideId, JSON.stringify(slide)))
        last = {
          label: interfaceCopy('第 {{v0}} 页：{{v1}}', {
            v0: index + 1,
            v1: slide.elements.find((item) => item.text)?.text ?? ''
          }),
          slideId: slide.slideId
        };
    }
    if (
      page?.slideId &&
      (!previous.size || page.version === view.version) &&
      slides.some((item) => item.slideId === page.slideId)
    )
      return { label: page.title, slideId: page.slideId };
  }
  return last;
}

export function OfficeWritingStatus({
  view,
  surface,
  onFollow,
  busy
}: {
  view: OfficeDocument;
  surface: RefObject<HTMLElement | null>;
  onFollow: (position: Position) => void;
  busy: boolean;
}) {
  useInterfaceLanguage();
  const active = useContext(OfficeViewActive);
  const [following, setFollowing] = useState(true);
  const [position, setPosition] = useState<Position>();
  const previous = useRef(new Map<string, string>());
  const follow = useRef(onFollow);
  follow.current = onFollow;
  useLayoutEffect(() => {
    const current = new Map<string, string>();
    const next = changedPosition(view, previous.current, current);
    previous.current = current;
    const turn = view.result?.collaborationVersions?.at(-1);
    if (next && !(turn?.author === 'human' && turn.last === view.version)) setPosition(next);
  }, [view]);
  useLayoutEffect(() => {
    const root = surface.current;
    if (!active || !root || !position || busy) return;
    if (!position.blockId) {
      if (following) follow.current(position);
      return;
    }
    const reader = root.querySelector<HTMLElement>('.office-word-pages');
    const target = Array.from(
      reader?.querySelectorAll<HTMLElement>('[data-office-block]') ?? []
    ).find((node) => node.dataset.officeBlock === position.blockId);
    if (!reader || !target) return;
    target.dataset.wordUpdate = 'true';
    if (following) {
      const viewport = reader.getBoundingClientRect();
      const rect = target.getBoundingClientRect();
      if (rect.bottom > viewport.bottom - 40)
        reader.scrollTop += rect.bottom - viewport.bottom + 40;
      else if (rect.top < viewport.top + 40) reader.scrollTop += rect.top - viewport.top - 40;
    }
    return () => {
      delete target.dataset.wordUpdate;
    };
  }, [active, surface, position, following, busy]);
  useLayoutEffect(() => {
    const root = surface.current;
    if (!following || !active || !root) return;
    const pause = (event: Event) => {
      if (!(event.target instanceof Element && event.target.closest('.office-writing')))
        setFollowing(false);
    };
    const events = ['wheel', 'pointerdown', 'focusin', 'keydown'];
    for (const event of events)
      root.addEventListener(event, pause, { capture: true, passive: true });
    return () => {
      for (const event of events) root.removeEventListener(event, pause, true);
    };
  }, [following, surface, active]);
  const action = interfaceCopy(following ? '暂停跟随' : '回到写入位置');
  return (
    <div className="office-writing">
      <PenLine size={14} aria-hidden />
      <span role="status">{interfaceCopy('智能体写作中')}</span>
      <span className="office-writing-section" title={position?.label}>
        {position?.label}
      </span>
      <Button
        type="text"
        aria-label={action}
        title={action}
        size="small"
        icon={following ? <Pause size={13} /> : <ArrowDownToLine size={13} />}
        onClick={() => setFollowing(!following)}
      >
        <span className="office-writing-action">{action}</span>
      </Button>
    </div>
  );
}
