import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:valAx/c:tickLblPos val="none" hides only the tick labels; the axis line and
// its tick marks stay. The category axis models this (delete vs tickLblPos), but
// the value axis folded both into one `visible` flag, so tickLblPos=none erased
// the whole axis line and its tick stubs.
const chartXml = (tickLblPos: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="3"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorTickMark val="out"/><c:tickLblPos val="${tickLblPos}"/><c:majorUnit val="1"/></c:valAx>` +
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

const lineCount = (svg: string) => (svg.match(/<line /g) ?? []).length;
const axisLabelCount = (svg: string) =>
  (svg.match(/<text x="[\d.]+" y="[\d.]+" text-anchor="end"/g) ?? []).length;

test('tickLblPos=none hides the value labels but keeps the axis line and tick marks', () => {
  const shown = renderChart(parseChart(chartXml('nextTo'))!);
  const hidden = renderChart(parseChart(chartXml('none'))!);
  // The value-axis labels disappear…
  expect(axisLabelCount(hidden)).toBeLessThan(axisLabelCount(shown));
  // …but the axis line and tick stubs remain (only labels differ, ~4 labels).
  expect(lineCount(hidden)).toBe(lineCount(shown));
});
