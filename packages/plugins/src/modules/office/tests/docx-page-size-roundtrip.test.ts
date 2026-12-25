import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { DocxFormatEngine } from '../../../../../office/src/docx-format';

interface PageLayoutView extends Record<string, unknown> {
  pageSize?: string;
  orientation?: string;
  widthPt: number;
  heightPt: number;
}

function blankDocument() {
  const engine = new DocxFormatEngine();
  let document = (engine.create('页面', 'blank') as { document: Uint8Array }).document;
  const layout = () =>
    (engine.inspect(document).metadata as unknown as { pageLayout: PageLayoutView }).pageLayout;
  return {
    layout,
    apply: (commands: unknown[]) => {
      document = engine.apply(document, commands as never).document;
    }
  };
}

/** A3 is 29.7 x 41.99 cm; the dialog converts displayed centimetres to points. */
const centimetresToPoints = (value: number) => value / (2.54 / 72);

describe('Word paper size through the real docx engine', () => {
  it('applies explicit dimensions for a paper preset the engine has no name for', () => {
    const { layout, apply } = blankDocument();
    expect(layout().pageSize).toBe('A4');

    // The command OfficeWordPageSettings builds after choosing 纸张大小 A3.
    apply([
      {
        type: 'setPageLayout',
        pageLayout: {
          orientation: 'portrait',
          widthPt: centimetresToPoints(29.7),
          heightPt: centimetresToPoints(41.99),
          marginTopPt: 72,
          marginBottomPt: 72,
          marginLeftPt: 90,
          marginRightPt: 90,
          columns: 1
        }
      }
    ]);

    const page = layout();
    // Stored in twentieths of a point, so the inspected size rounds to 0.05 pt.
    expect(page.widthPt).toBeCloseTo(841.9, 1);
    expect(page.heightPt).toBeCloseTo(1190.25, 1);
    expect(page.pageSize).toBe('custom');
    expect(page.orientation).toBe('portrait');
  });

  it('preserves landscape custom dimensions and square landscape orientation across reopen', () => {
    const { layout, apply } = blankDocument();
    apply([
      {
        type: 'setPageLayout',
        pageLayout: {
          orientation: 'landscape',
          widthPt: centimetresToPoints(41.99),
          heightPt: centimetresToPoints(29.7)
        }
      }
    ]);
    expect(layout().widthPt).toBeCloseTo(1190.25, 1);
    expect(layout().heightPt).toBeCloseTo(841.9, 1);
    expect(layout().orientation).toBe('landscape');
    expect(layout().pageSize).toBe('custom');

    // Swaps axes when explicit dimensions contradict portrait orientation.
    apply([
      {
        type: 'setPageLayout',
        pageLayout: { orientation: 'portrait', widthPt: 841.9, heightPt: 595.3 }
      }
    ]);
    expect(layout().widthPt).toBeCloseTo(595.3, 1);
    expect(layout().heightPt).toBeCloseTo(841.9, 1);
    expect(layout().orientation).toBe('portrait');

    // Square custom pages keep their stored w:orient="landscape".
    apply([
      {
        type: 'setPageLayout',
        pageLayout: {
          orientation: 'landscape',
          widthPt: 500,
          heightPt: 500,
          marginTopPt: 36,
          marginBottomPt: 36,
          marginLeftPt: 36,
          marginRightPt: 36
        }
      }
    ]);
    expect(layout().widthPt).toBeCloseTo(500, 1);
    expect(layout().heightPt).toBeCloseTo(500, 1);
    expect(layout().orientation).toBe('landscape');
    expect(layout().pageSize).toBe('custom');
  });

  it('still applies the named A4 and Letter sizes exactly', () => {
    const { layout, apply } = blankDocument();
    apply([{ type: 'setPageLayout', pageLayout: { pageSize: 'Letter' } }]);
    expect(layout().widthPt).toBeCloseTo(612, 1);
    expect(layout().heightPt).toBeCloseTo(792, 1);
    apply([{ type: 'setPageLayout', pageLayout: { pageSize: 'A4' } }]);
    expect(layout().widthPt).toBeCloseTo(595.3, 1);
    expect(layout().heightPt).toBeCloseTo(841.9, 1);
  });

  it('supports explicit dimensions in compose and exposes setPageLayout schema in capabilities', () => {
    const engine = new DocxFormatEngine();
    const source = (engine.create('页面', 'blank') as { document: Uint8Array }).document;
    const composed = engine.compose(source, {
      kind: 'docx',
      title: 'A3 Report',
      pageLayout: {
        widthPt: centimetresToPoints(29.7),
        heightPt: centimetresToPoints(41.99),
        orientation: 'portrait'
      },
      blocks: [{ type: 'paragraph', text: 'Body' }]
    });
    const page = (composed.metadata as unknown as { pageLayout: PageLayoutView }).pageLayout;
    expect(page.widthPt).toBeCloseTo(841.9, 1);
    expect(page.heightPt).toBeCloseTo(1190.25, 1);
    expect(page.pageSize).toBe('custom');

    const schemas = engine.capabilities()['commandSchemas'] as Record<string, object>;
    expect(schemas['setPageLayout']).toBeDefined();
    const validate = new Ajv().compile(schemas['setPageLayout']!);
    expect(validate({ type: 'setPageLayout', pageLayout: { pageSize: 'A4' } })).toBe(true);
    expect(validate({ type: 'setPageLayout', pageLayout: { widthPt: 500, heightPt: 700 } })).toBe(
      true
    );
    expect(validate({ type: 'setPageLayout', pageLayout: { orientation: 'landscape' } })).toBe(
      true
    );
    expect(validate({ type: 'setPageLayout', pageLayout: { widthPt: 500 } })).toBe(false);
    expect(validate({ type: 'setPageLayout', pageLayout: { heightPt: 700 } })).toBe(false);
    expect(
      validate({
        type: 'setPageLayout',
        pageLayout: { pageSize: 'A4', widthPt: 500, heightPt: 700 }
      })
    ).toBe(false);
    expect(validate({ type: 'setPageLayout', pageLayout: { pageSize: 'A4', widthPt: 500 } })).toBe(
      false
    );
    expect(validate({ type: 'setPageLayout', pageLayout: { widthPt: 7.1, heightPt: 700 } })).toBe(
      false
    );
  });

  it('validates content area against twip-quantized dimensions and margins', () => {
    const { apply } = blankDocument();
    // 72.01 pt rounds to 1440 twips (72.0 pt); 18 + 18 = 36 pt leaves 36 pt (not > 36 pt).
    expect(() =>
      apply([
        {
          type: 'setPageLayout',
          pageLayout: {
            widthPt: 72.01,
            heightPt: 500,
            marginLeftPt: 18,
            marginRightPt: 18,
            marginTopPt: 18,
            marginBottomPt: 18
          }
        }
      ])
    ).toThrow(/too little content area/);
  });

  it('accepts boundary points and rejects ambiguous, incomplete or out-of-range dimensions', () => {
    const { layout, apply } = blankDocument();
    apply([
      {
        type: 'setPageLayout',
        pageLayout: {
          widthPt: 1584,
          heightPt: 1584,
          marginTopPt: 0,
          marginBottomPt: 0,
          marginLeftPt: 0,
          marginRightPt: 0
        }
      }
    ]);
    expect(layout().widthPt).toBeCloseTo(1584, 1);
    expect(layout().heightPt).toBeCloseTo(1584, 1);

    for (const pageLayout of [
      { pageSize: 'A4', widthPt: 841.9, heightPt: 1190.3 },
      { pageSize: 'Letter', widthPt: 612, heightPt: 792 },
      { widthPt: 841.9 },
      { heightPt: 1190.3 },
      { widthPt: 0, heightPt: 1190.3 },
      { widthPt: 7.1, heightPt: 1190.3 },
      { widthPt: 841.9, heightPt: 1584.1 },
      { widthPt: Number.NaN, heightPt: 1190.3 },
      { widthPt: 841.9, heightPt: Number.POSITIVE_INFINITY },
      { widthPt: 841.9, heightPt: 2000 }
    ])
      expect(() => apply([{ type: 'setPageLayout', pageLayout }])).toThrow(
        /page layout values are invalid/
      );
  });
});
