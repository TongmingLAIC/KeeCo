import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

function chartXml(plot: string) {
  return parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>`
    )
  );
}

const series =
  `<c:ser><c:tx><c:v>S</c:v></c:tx>` +
  `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>` +
  `</c:ser>`;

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

const valueAxis = `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>`;

function categoryAxis(gridlines: string) {
  return (
    `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>` +
    gridlines +
    `<c:tickLblPos val="nextTo"/></c:catAx>`
  );
}

const dashedGrid = `<c:majorGridlines><c:spPr><a:ln><a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>`;

test('category-axis gridlines draw vertical lines on a column chart', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis(dashedGrid)}${valueAxis}`
    )
  )!;
  expect(chart.showCategoryGridlines).toBe(true);
  expect(chart.categoryGridlineColor).toBe('#ABCDEF');
  const svg = renderChart(chart);
  // Vertical gridlines carry the colour and have equal x1/x2; the middle one
  // sits at the plot centre (x=310 for a 28..592 plot).
  expect(svg).toContain('stroke="#ABCDEF"');
  expect(svg).toMatch(/<line x1="310\.00" y1="[\d.]+" x2="310\.00" y2="[\d.]+" stroke="#ABCDEF"/);
});

test('an undeclared category gridline draws nothing', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis('')}${valueAxis}`
    )
  )!;
  expect(chart.showCategoryGridlines).toBe(false);
});
