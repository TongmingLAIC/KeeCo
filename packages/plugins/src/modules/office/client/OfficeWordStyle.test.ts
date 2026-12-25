import { expect, it } from 'vitest';
import {
  applyWordFormatChange,
  underlineCssStyle,
  underlineStyle,
  wordParagraphStyle,
  wordStyleChoices,
  wordStyleLabel,
  wordTextStyle
} from './OfficeWordStyle';

it('prefers a built-in style label, then the declared name, then the id', () => {
  expect(wordStyleLabel('Heading1', 'heading 1')).toBe('标题 1');
  expect(wordStyleLabel('ThemeQuote', '引用样式')).toBe('引用样式');
  expect(wordStyleLabel('CustomId')).toBe('CustomId');
});

it('labels the built-in styles and always offers both list styles', () => {
  const choices = wordStyleChoices([
    { id: 'Normal', name: 'Normal' },
    { id: 'Heading1', name: 'heading 1' }
  ]);
  expect(choices).toEqual([
    { id: 'Normal', label: '正文' },
    { id: 'Heading1', label: '标题 1' },
    { id: 'ListBullet', label: '项目符号列表' },
    { id: 'ListNumber', label: '编号列表' }
  ]);
});

it('keeps a document style name that has no built-in label', () => {
  expect(wordStyleChoices([{ id: 'ThemeQuote', name: '引用样式' }])).toEqual([
    { id: 'ThemeQuote', label: '引用样式' },
    { id: 'ListBullet', label: '项目符号列表' },
    { id: 'ListNumber', label: '编号列表' }
  ]);
});

it('never offers the same style twice', () => {
  const choices = wordStyleChoices([
    { id: 'ListBullet', name: '项目符号列表' },
    { id: 'Normal', name: 'Normal' },
    { id: 'Normal', name: '正文' }
  ]);
  expect(choices.map((choice) => choice.id)).toEqual(['ListBullet', 'Normal', 'ListNumber']);
});

it('falls back to the built-in styles when the document declares none', () => {
  expect(wordStyleChoices([]).map((choice) => choice.id)).toEqual([
    'Normal',
    'Title',
    'Heading1',
    'Heading2',
    'Heading3',
    'ListBullet',
    'ListNumber'
  ]);
});
it('restores inherited color on textColor none, keeps shading none explicit, and omits raw none from CSS', () => {
  const inherited = { textColor: '#224466', shading: '#FFEEAA' };
  const format = { textColor: '#FF0000', shading: '#00FF00' };
  applyWordFormatChange(format, { textColor: 'none', shading: 'none' }, inherited);
  expect(format).toEqual({ textColor: '#224466', shading: 'none' });

  const plain = { textColor: '#FF0000', shading: '#00FF00' };
  applyWordFormatChange(plain, { textColor: 'none', shading: 'none' }, {});
  expect(plain).toEqual({ shading: 'none' });

  expect(wordTextStyle({ textColor: 'none', shading: 'none' })).toMatchObject({
    color: undefined,
    backgroundColor: undefined
  });
});

it('normalizes the underline flag and line styles', () => {
  expect(underlineStyle(undefined)).toBeUndefined();
  expect(underlineStyle(false)).toBeUndefined();
  expect(underlineStyle(true)).toBe('single');
  expect(underlineStyle('single')).toBe('single');
  expect(underlineStyle('wave')).toBe('wave');
});

it('maps every underline style to the closest CSS line style', () => {
  expect(underlineCssStyle('single')).toBe('solid');
  expect(underlineCssStyle('thick')).toBe('solid');
  expect(underlineCssStyle('double')).toBe('double');
  expect(underlineCssStyle('dotted')).toBe('dotted');
  expect(underlineCssStyle('dashed')).toBe('dashed');
  expect(underlineCssStyle('dotDash')).toBe('dashed');
  expect(underlineCssStyle('dotDotDash')).toBe('dotted');
  expect(underlineCssStyle('wave')).toBe('wavy');
});

it('renders underline styles at the shared lowered baseline', () => {
  const wave = wordTextStyle({ underline: 'wave' });
  expect(wave.textDecorationLine).toBe('underline');
  expect(wave.textDecorationStyle).toBe('wavy');
  expect(wave.textUnderlineOffset).toBe('3px');

  const thick = wordTextStyle({ underline: 'thick' });
  expect(thick.textDecorationThickness).toBe('0.12em');

  const legacy = wordTextStyle({ underline: true });
  expect(legacy.textUnderlineOffset).toBe('3px');

  const strikeOnly = wordTextStyle({ strike: true });
  expect(strikeOnly.textDecorationLine).toBe('line-through');
  expect(strikeOnly.textDecorationStyle).toBeUndefined();

  const cleared = wordTextStyle({ underline: false });
  expect(cleared.textDecorationLine).toBe('none');
  expect(cleared.textDecorationStyle).toBeUndefined();
});

it('scales a run by its character scale percent', () => {
  // Word characterScale widens/narrows the glyphs; the run font grows by the ratio.
  expect(wordTextStyle({ characterScale: 200, fontSizePt: 10 }).fontSize).toBe('20pt');
  expect(wordTextStyle({ characterScale: 50, fontSizePt: 10 }).fontSize).toBe('5pt');
  // 100% is the implicit default and leaves the size untouched.
  expect(wordTextStyle({ characterScale: 100, fontSizePt: 10 }).fontSize).toBe('10pt');
  expect(wordTextStyle({ fontSizePt: 10 }).fontSize).toBe('10pt');
});

it('maps a multiple line spacing to a ratio and a fixed spacing to points', () => {
  expect(wordParagraphStyle({ lineSpacingPercent: 150 }).lineHeight).toBe(1.5);
  expect(wordParagraphStyle({ lineSpacingPt: 18, lineSpacingRule: 'exact' }).lineHeight).toBe(
    '18pt'
  );
  // Fixed spacing wins when both are present, matching how the engine stores it.
  expect(
    wordParagraphStyle({ lineSpacingPercent: 150, lineSpacingPt: 24, lineSpacingRule: 'atLeast' })
      .lineHeight
  ).toBe('24pt');
  expect(wordParagraphStyle({}).lineHeight).toBeUndefined();
});

it('maps paragraph pagination controls to break and widow rules', () => {
  const paginated = wordParagraphStyle({ keepNext: true, keepLines: true, widowControl: false });
  expect(paginated.breakAfter).toBe('avoid');
  expect(paginated.breakInside).toBe('avoid');
  expect(paginated.orphans).toBe(1);
  expect(paginated.widows).toBe(1);
  // The default leaves the browser's own break and widow handling alone.
  const plain = wordParagraphStyle({});
  expect(plain.breakAfter).toBeUndefined();
  expect(plain.breakInside).toBeUndefined();
  expect(plain.orphans).toBeUndefined();
  expect(plain.widows).toBeUndefined();
});

it('lets a Latin word break mid-word only when wordWrap is set', () => {
  expect(wordParagraphStyle({ wordWrap: true }).overflowWrap).toBe('anywhere');
  // The default keeps the browser's normal word wrapping so a long word runs on.
  expect(wordParagraphStyle({}).overflowWrap).toBeUndefined();
});
