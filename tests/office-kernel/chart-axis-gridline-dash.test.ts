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

test('a dashed major gridline renders a stroke-dasharray', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>` +
        `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln><a:solidFill><a:srgbClr val="999999"/></a:solidFill><a:prstDash val="dash"/></a:ln></c:spPr></c:majorGridlines><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>`
    )
  )!;
  expect(chart.gridlineDash).toBe('4 3');
  expect(renderChart(chart)).toMatch(/stroke="#999999"[^>]*stroke-dasharray="4 3"/);
});

test('a dashed value axis and category axis carry their own dashes', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>` +
        `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:spPr><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:prstDash val="dot"/></a:ln></c:spPr><c:tickLblPos val="nextTo"/></c:catAx>` +
        `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:spPr><a:ln><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:prstDash val="sysDash"/></a:ln></c:spPr><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>`
    )
  )!;
  expect(chart.categoryAxisLineDash).toBe('1 3');
  expect(chart.axisLineDash).toBe('3 1');
  const svg = renderChart(chart);
  expect(svg).toMatch(/stroke="#FF0000"[^>]*stroke-dasharray="1 3"/);
  expect(svg).toMatch(/stroke="#00FF00"[^>]*stroke-dasharray="3 1"/);
});
