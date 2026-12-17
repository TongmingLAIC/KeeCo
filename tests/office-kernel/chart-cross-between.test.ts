import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:valAx/c:crossBetween "between" (default) puts category-axis gridlines and
// tick marks on the category boundaries; "midCat" puts them at the category
// centres. The renderer always used boundaries, so a midCat chart's gridlines
// ran between the bars instead of through them.
const chartXml = (crossBetween?: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:majorTickMark val="out"/></c:catAx>' +
        `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/>${crossBetween !== undefined ? `<c:crossBetween val="${crossBetween}"/>` : ''}</c:valAx>` +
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

// Category-axis tick stubs hang below the bottom axis; collect their x.
const tickXs = (svg: string): number[] => {
  const lines = [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)];
  // Vertical short stubs whose y span is 8px, at the bottom axis.
  const ys = lines
    .filter((m) => m[1] === m[3])
    .map((m) => ({ x: Number(m[1]), y1: Number(m[2]), y2: Number(m[4]) }));
  const maxY = Math.max(...ys.map((s) => Math.max(s.y1, s.y2)));
  return ys
    .filter((s) => Math.max(s.y1, s.y2) >= maxY - 1 && Math.abs(s.y2 - s.y1) <= 9)
    .map((s) => s.x)
    .sort((a, b) => a - b);
};

test('crossBetween=midCat shifts category tick marks to the centres', () => {
  const between = tickXs(renderChart(parseChart(chartXml())!));
  const midCat = tickXs(renderChart(parseChart(chartXml('midCat'))!));
  // Both have two categories, but the tick positions differ: boundaries vs centres.
  expect(between.length).toBeGreaterThan(0);
  expect(midCat.length).toBeGreaterThan(0);
  expect(midCat).not.toEqual(between);
});
