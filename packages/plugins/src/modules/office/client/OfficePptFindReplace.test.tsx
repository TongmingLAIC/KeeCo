import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import type { OfficeSession } from './useOfficeSession';
import { OfficePptFindReplace } from './OfficePptFindReplace';

const slide: OfficeSlide = {
  slideId: 'slide-1',
  elements: [
    {
      elementId: 'shape-1',
      kind: 'shape',
      name: '标题',
      capability: 'editableVerified',
      text: '本周记录',
      paragraphs: [{ paragraphId: 'p1', text: '本周记录' }]
    }
  ]
};
const secondSlide: OfficeSlide = {
  slideId: 'slide-2',
  elements: [
    {
      elementId: 'shape-2',
      kind: 'shape',
      name: '说明',
      capability: 'editableVerified',
      text: '下周记录',
      paragraphs: [{ paragraphId: 'p2', text: '下周记录' }]
    }
  ]
};

function sessionWith(slides: OfficeSlide[], run = vi.fn(async () => true)) {
  return {
    document: {
      documentId: 'deck',
      version: 3,
      digest: 'v3',
      format: 'pptx',
      result: { inspect: { slides } }
    },
    busy: '',
    conflict: false,
    uncertain: false,
    awaitingRefresh: false,
    dirty: false,
    run
  } as unknown as OfficeSession;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.localStorage.removeItem('keeco.office.ppt-find-scope');
});

it('counts matches across the deck and replaces all of them', async () => {
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([slide, secondSlide], run)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  fireEvent.change(within(panel).getByRole('textbox', { name: '替换内容' }), {
    target: { value: '纪要' }
  });
  const replace = within(panel).getByRole('button', { name: /全部替换/ });
  expect(replace.textContent).toContain('2');
  fireEvent.click(replace);
  expect(run).toHaveBeenCalledWith(
    'transact',
    expect.objectContaining({
      baseVersion: 3,
      baseDigest: 'v3',
      commands: [
        expect.objectContaining({
          type: 'replaceAllText',
          find: '记录',
          replacement: '纪要',
          expectedMatches: 2
        })
      ]
    })
  );
});

it('replaces only the first occurrence with replaceText', async () => {
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([slide, secondSlide], run)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  fireEvent.change(within(panel).getByRole('textbox', { name: '替换内容' }), {
    target: { value: '纪要' }
  });
  fireEvent.click(within(panel).getByRole('button', { name: '替换第一处' }));
  expect(run).toHaveBeenCalledWith(
    'transact',
    expect.objectContaining({
      baseVersion: 3,
      baseDigest: 'v3',
      commands: [
        {
          type: 'replaceText',
          elementId: 'shape-1',
          paragraphId: 'p1',
          expectedText: '记录',
          text: '纪要',
          allowOverflow: true
        }
      ]
    })
  );
  expect(await within(panel).findByText('已替换第一处')).toBeTruthy();
});

it('blocks the single replace when one paragraph holds several matches', async () => {
  const doubled: OfficeSlide = {
    slideId: 'slide-1',
    elements: [
      {
        elementId: 'shape-1',
        kind: 'shape',
        name: '标题',
        capability: 'editableVerified',
        text: '记录记录',
        paragraphs: [{ paragraphId: 'p1', text: '记录记录' }]
      }
    ]
  };
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([doubled], run)} slide={doubled} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  const single = within(panel).getByRole('button', { name: '替换第一处' }) as HTMLButtonElement;
  expect(single.disabled).toBe(true);
  // Replace-all stays available: it is the correct command for several hits.
  expect(
    (within(panel).getByRole('button', { name: /全部替换/ }) as HTMLButtonElement).disabled
  ).toBe(false);
  fireEvent.click(single);
  expect(run).not.toHaveBeenCalled();
});

it('scopes to the current slide when its radio is selected', async () => {
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([slide, secondSlide], run)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  fireEvent.click(within(panel).getByRole('radio', { name: '当前页' }));
  const replace = within(panel).getByRole('button', { name: /全部替换/ });
  expect(replace.textContent).toContain('1');
  fireEvent.click(replace);
  expect(run).toHaveBeenCalledWith(
    'transact',
    expect.objectContaining({
      commands: [
        expect.objectContaining({ type: 'replaceAllText', expectedMatches: 1, slideId: 'slide-1' })
      ]
    })
  );
  expect(window.localStorage.getItem('keeco.office.ppt-find-scope')).toBe('slide');
});

it('reuses the scope chosen on a previous open', async () => {
  window.localStorage.setItem('keeco.office.ppt-find-scope', 'slide');
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([slide, secondSlide], run)} slide={slide} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  expect(within(panel).getByRole('radio', { name: '当前页', checked: true })).toBeTruthy();
  expect(within(panel).getByRole('button', { name: /全部替换/ }).textContent).toContain('1');
});

it('marks a non-editable match unsafe and blocks replacement', async () => {
  const locked: OfficeSlide = {
    slideId: 'slide-1',
    elements: [
      {
        elementId: 'pic-1',
        kind: 'picture',
        name: '图',
        capability: 'locked',
        text: '记录',
        paragraphs: [{ paragraphId: 'p1', text: '记录' }]
      }
    ]
  };
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([locked], run)} slide={locked} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: '记录' }
  });
  expect(await within(panel).findByText(/不可安全替换/)).toBeTruthy();
  expect(
    (within(panel).getByRole('button', { name: /全部替换/ }) as HTMLButtonElement).disabled
  ).toBe(true);
  expect(run).not.toHaveBeenCalled();
});

it('blocks replacement when the match splits a grapheme cluster', async () => {
  // "café" typed with a combining accent. Searching for a bare 'e' matches a
  // range the kernel refuses to replace, so replace-all must not be offered.
  const decomposed: OfficeSlide = {
    slideId: 'slide-1',
    elements: [
      {
        elementId: 'shape-1',
        kind: 'shape',
        name: '标题',
        capability: 'editableVerified',
        text: 'cafe\u0301',
        paragraphs: [{ paragraphId: 'p1', text: 'cafe\u0301' }]
      }
    ]
  };
  const run = vi.fn(async () => true);
  render(<OfficePptFindReplace session={sessionWith([decomposed], run)} slide={decomposed} />);
  fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
  const panel = await screen.findByRole('search', { name: '查找替换幻灯片文字' });
  fireEvent.change(within(panel).getByRole('textbox', { name: '查找内容' }), {
    target: { value: 'e' }
  });
  expect(await within(panel).findByText(/不可安全替换/)).toBeTruthy();
  const replace = within(panel).getByRole('button', { name: /全部替换/ }) as HTMLButtonElement;
  expect(replace.disabled).toBe(true);
  fireEvent.click(replace);
  expect(run).not.toHaveBeenCalled();
});
