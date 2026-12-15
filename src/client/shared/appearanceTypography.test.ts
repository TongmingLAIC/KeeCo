import { describe, expect, it } from 'vitest';
import postcss from 'postcss';
import { appearanceTypographyCss } from './appearanceTypographyCss';
import {
  applyTypographyToDocument,
  appearanceFontSizeLevels,
  createInterfaceTypeScale,
  createTypographyCssVars,
  resolveAppearanceFontSizePx
} from './appearanceTypography';

const compile = (css: string, file = '/repo/src/client/app/shells/shell.css') =>
  postcss([appearanceTypographyCss()])
    .process(css, { from: file })
    .then((result) => result.css);

describe('global typography', () => {
  it.each(appearanceFontSizeLevels)('keeps UI roles aligned at font level %s', (level) => {
    const vars = createTypographyCssVars('yahei', level) as Record<string, string>;
    const type = createInterfaceTypeScale(resolveAppearanceFontSizePx(level));
    for (const role of ['body', 'control']) {
      expect(vars[`--keeco-font-${role}`]).toBe(`${type.body}px`);
    }
    expect(vars['--keeco-font-label']).toBe(`${type.label}px`);
    expect(vars['--keeco-font-process']).toBe(`${type.label}px`);
    expect(vars['--keeco-font-section']).toBe(`${type.section}px`);
    expect(vars['--keeco-font-title']).toBe(`${type.title}px`);
    expect(parseFloat(vars['--keeco-font-caption'])).toBeGreaterThanOrEqual(12);
    expect(vars['--keeco-font-content']).toBe(`${type.body + 1}px`);
  });

  it('keeps the default role ladder at 12/13/14/16/20', () => {
    const vars = createTypographyCssVars() as Record<string, string>;
    expect(vars['--keeco-font-caption']).toBe('12px');
    expect(vars['--keeco-font-label']).toBe('13px');
    expect(vars['--keeco-font-process']).toBe('13px');
    expect(vars['--keeco-font-body']).toBe('14px');
    expect(vars['--keeco-font-section']).toBe('16px');
    expect(vars['--keeco-font-title']).toBe('20px');
  });

  it('publishes preferences for portals and rem text, then restores previous document styles', () => {
    const doc = document.implementation.createHTMLDocument();
    doc.documentElement.style.fontSize = '16px';
    const cleanup = applyTypographyToDocument('songti', 4, doc);
    expect(doc.documentElement.style.fontFamily).toContain('Songti SC');
    expect(parseFloat(doc.documentElement.style.fontSize)).toBeCloseTo((16 * 18) / 14);
    expect(doc.documentElement.style.getPropertyValue('--keeco-font-size')).toBe('18px');
    expect(
      createTypographyCssVars('songti', 4)[
        '--keeco-font-content' as keyof ReturnType<typeof createTypographyCssVars>
      ]
    ).toBe('19px');
    cleanup();
    expect(doc.documentElement.style.fontSize).toBe('16px');
    expect(doc.documentElement.style.getPropertyValue('--keeco-font-size')).toBe('');
  });

  it('scales legacy UI type and leading once while preserving layout and unitless leading', async () => {
    const css =
      '.label { font-size: 13px; line-height: 20px; width: 100px } .code { font: 12px/1.7 monospace }';
    const result = await compile(css);
    expect(result).toContain('font-size: calc(13px * var(--keeco-font-size-scale, 1))');
    expect(result).toContain('line-height: calc(20px * var(--keeco-font-size-scale, 1))');
    expect(result).toContain('width: 100px');
    expect(result).toContain('font: calc(12px * var(--keeco-font-size-scale, 1))/1.7 monospace');
    expect(await compile(result)).toBe(result);
  });

  it('scales responsive titles and built-in plugin panels without touching canvas document text', async () => {
    const title = '.title { font-size: clamp(22px, 3cqi, 26px) }';
    const result = await compile(title);
    expect(result).toContain('calc(clamp(22px, 3cqi, 26px) * var(--keeco-font-size-scale, 1))');
    expect(await compile(result)).toBe(result);
    expect(
      await compile(
        '.panel { font-size: 14px }',
        '/repo/packages/plugins/src/modules/meeting/client/UnifiedMeeting.css'
      )
    ).toContain('calc(14px');
    expect(await compile('.office-ppt-object { font-size: 18px }')).toBe(
      '.office-ppt-object { font-size: 18px }'
    );
  });

  it('leaves token-based text, document typography and third party styles unchanged', async () => {
    for (const css of [
      '.text { font-size: var(--keeco-font-content, 15px) }',
      '.office-word-paragraph.is-heading1 { font-size: 23px }'
    ]) {
      expect(await compile(css)).toBe(css);
    }
    const css = '.text { font-size: 14px }';
    for (const file of [
      '/repo/node_modules/vendor/style.css',
      '/repo/src/client/shared/resourceDocument/upstream.generated.css',
      '/repo/src/client/components/advanced/resourceDocument/pdf/PdfTextLayer.css'
    ]) {
      expect(await compile(css, file)).toBe(css);
    }
  });
});
