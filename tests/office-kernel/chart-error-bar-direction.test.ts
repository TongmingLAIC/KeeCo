import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:errBars/c:errBarType "plus"/"minus" draws a one-sided whisker (only above
// or only below the point); the default "both" draws both halves.
const chartXml = (errBarType: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:errBars><c:errBarType val="${errBarType}"/><c:errValType val="fixedVal"/><c:val val="1"/></c:errBars>` +
        '</c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:lineChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="6"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
        '</c:plotArea></c:chart></c:chartSpace>'
    )
  );

function renderChart(chart: NonNullable<ReturnType<typeof parseChart>>): string {
  const list: DisplayList = {
    slideId: 'chart',
    width: 600,
    height: 360,
    profile: 'high-fidelity-vector',
    coverage: { total: 1, rendered: 1, missing: [] },
    unsupportedVisuals: [],
    items: [
      {
        elementId: 'chart',
        kind: 'graphicFrame',
        name: 'Chart 1',
        x: 0,
        y: 0,
        width: 600,
        height: 360,
        chartView: chart
      }
    ]
  };
  return renderSvg(list);
}

// The whisker stem is the vertical line at the point's x. A "both" whisker
// spans value-1..value+1; a "plus" whisker spans only value..value+1, so it is
// shorter.
const stemLength = (svg: string): number => {
  // Anchor on the point's marker so the value-axis line (also vertical) is not
  // mistaken for the whisker.
  const marker = /<circle cx="([\d.]+)"/.exec(svg);
  if (!marker) return 0;
  const x = marker[1];
  const stems = [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)]
    .filter((m) => m[1] === x && m[3] === x && m[2] !== m[4])
    .map((m) => Math.abs(Number(m[2]) - Number(m[4])));
  return Math.max(0, ...stems);
};

test('a one-sided (plus) error bar is half the height of a both-sided one', () => {
  const both = stemLength(renderChart(parseChart(chartXml('both'))!));
  const plus = stemLength(renderChart(parseChart(chartXml('plus'))!));
  expect(plus).toBeGreaterThan(0);
  expect(plus).toBeLessThan(both * 0.75);
});
