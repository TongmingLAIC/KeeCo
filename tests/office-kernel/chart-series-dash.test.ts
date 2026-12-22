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

function lineSeries(dash?: string) {
  const dashXml = dash ? `<a:prstDash val="${dash}"/>` : '';
  return (
    `<c:ser><c:tx><c:v>S</c:v></c:tx>` +
    `<c:spPr><a:ln w="31750"><a:solidFill><a:srgbClr val="06B6D4"/></a:solidFill>${dashXml}</a:ln></c:spPr>` +
    `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
    `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`
  );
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

test('a dashed line series carries its dash onto the polyline', () => {
  const chart = parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${lineSeries('dash')}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
    )
  )!;
  expect(chart.series[0]?.dash).toBe('4 3');
  const poly = renderChart(chart).match(/<polyline[^>]*\/>/)?.[0] ?? '';
  expect(poly).toContain('stroke-dasharray="4 3"');
});

test('a solid line series emits no dash', () => {
  const chart = parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${lineSeries()}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
    )
  )!;
  expect(chart.series[0]?.dash).toBeUndefined();
  const poly = renderChart(chart).match(/<polyline[^>]*\/>/)?.[0] ?? '';
  expect(poly).not.toContain('stroke-dasharray');
});
