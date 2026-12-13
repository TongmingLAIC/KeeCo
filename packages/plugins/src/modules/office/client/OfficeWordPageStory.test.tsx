import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { OfficeWordPageStory } from './OfficeWordPageStory';

afterEach(cleanup);

const footer = [{ runs: [{ field: 'page' as const }] }];

it('numbers the editor PAGE field in the section format and start', () => {
  render(
    <OfficeWordPageStory
      kind="footer"
      label="页脚"
      paragraphs={footer}
      pageNumber={1}
      pageNumberFormat="lowerRoman"
      pageNumberStart={3}
    />
  );
  // Page 1, numbered from 3, in lower roman.
  expect(screen.getByText('iii')).toBeTruthy();
});

it('falls back to the decimal page number without a format', () => {
  render(<OfficeWordPageStory kind="footer" label="页脚" paragraphs={footer} pageNumber={2} />);
  expect(screen.getByText('2')).toBeTruthy();
});

it('applies the start offset in the default decimal format', () => {
  render(
    <OfficeWordPageStory
      kind="footer"
      label="页脚"
      paragraphs={footer}
      pageNumber={1}
      pageNumberStart={5}
    />
  );
  expect(screen.getByText('5')).toBeTruthy();
});
