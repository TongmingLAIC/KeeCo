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
  `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>甲</c:v></c:pt><c:pt idx="1"><c:v>乙</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>` +
  `</c:ser>`;

const valueAxis =
  `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling>` +
  `<c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>`;

function categoryAxis(deleteFlag = '0', tick = 'nextTo') {
  return (
    `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling>` +
    `<c:delete val="${deleteFlag}"/><c:axPos val="b"/><c:tickLblPos val="${tick}"/>` +
    `<c:spPr><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr></c:catAx>`
  );
}

function chartFor(catAxis: string) {
  return parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>${catAxis}${valueAxis}`
    )
  )!;
}

function renderChart(chart: ReturnType<typeof parseChart>): string {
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
        chartView: chart!
      }
    ]
  };
  return renderSvg(list);
}

test('a visible category axis keeps its labels and line', () => {
  const chart = chartFor(categoryAxis());
  expect(chart.categoryAxisVisible).toBe(true);
  expect(chart.categoryAxisLabelsVisible).toBe(true);
  const svg = renderChart(chart);
  expect(svg).toContain('>甲</text>');
  expect(svg).toContain('stroke="#FF0000"');
});

test('a deleted category axis hides its labels and line', () => {
  const chart = chartFor(categoryAxis('1', 'none'));
  expect(chart.categoryAxisVisible).toBe(false);
  const svg = renderChart(chart);
  expect(svg).not.toContain('>甲</text>');
  expect(svg).not.toContain('>乙</text>');
  expect(svg).not.toContain('stroke="#FF0000"');
});

test('tickLblPos=none hides only the category labels, keeping the line', () => {
  const chart = chartFor(categoryAxis('0', 'none'));
  expect(chart.categoryAxisVisible).toBe(true);
  expect(chart.categoryAxisLabelsVisible).toBe(false);
  const svg = renderChart(chart);
  expect(svg).not.toContain('>甲</text>');
  // The value axis and its tick labels still draw.
  expect(svg).toContain('>4</text>');
  expect(svg).toContain('stroke="#FF0000"');
});
