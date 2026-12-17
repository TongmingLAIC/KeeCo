import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CollaborationActivityProgress } from './CollaborationActivityProgress';

afterEach(cleanup);

function fillWidth(container: HTMLElement) {
  return (container.querySelector('.collaboration-activity-progress > i') as HTMLElement).style
    .width;
}

describe('CollaborationActivityProgress', () => {
  it('advances with reports and holds the fill when a later report moves backward', () => {
    const view = render(
      <CollaborationActivityProgress label="执行进度" completed={2} total={10} />
    );
    expect(view.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('2');
    expect(fillWidth(view.container)).toBe('20%');
    view.rerender(<CollaborationActivityProgress label="执行进度" completed={1} total={10} />);
    expect(view.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
    expect(fillWidth(view.container)).toBe('20%');
    view.rerender(<CollaborationActivityProgress label="执行进度" completed={5} total={10} />);
    expect(fillWidth(view.container)).toBe('50%');
  });

  it('holds the fill across a total change that would regress the ratio', () => {
    const view = render(
      <CollaborationActivityProgress label="执行进度" completed={8} total={10} />
    );
    expect(fillWidth(view.container)).toBe('80%');
    view.rerender(<CollaborationActivityProgress label="执行进度" completed={8} total={20} />);
    expect(fillWidth(view.container)).toBe('80%');
    view.rerender(<CollaborationActivityProgress label="执行进度" completed={17} total={20} />);
    expect(fillWidth(view.container)).toBe('85%');
  });

  it('stays indeterminate without a fill width when the total is unknown', () => {
    const view = render(<CollaborationActivityProgress label="执行进度" />);
    const bar = view.getByRole('progressbar');
    expect(bar.className).toContain('is-indeterminate');
    expect(fillWidth(view.container)).toBe('');
  });

  it('slides through CSS and stands still under reduced motion', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'app/pages/CollaborationTranscriptCards.css'),
      'utf8'
    );
    expect(css).toMatch(
      /\.collaboration-activity-progress > i \{[^}]*transition: width 300ms ease-out/s
    );
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.collaboration-activity-progress > i \{[^}]*transition: none/s
    );
  });
});
