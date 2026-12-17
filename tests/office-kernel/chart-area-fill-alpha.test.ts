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

const series = (spPr: string) =>
  `<c:ser><c:tx><c:v>S</c:v></c:tx>${spPr}` +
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

const area = (spPr: string) =>
  parseChart(
    chartXml(
      `<c:areaChart><c:grouping val="standard"/>${series(spPr)}<c:axId val="1"/><c:axId val="2"/></c:areaChart>`
    )
  )!;

test('series alpha drives the area fill opacity', () => {
  const chart = area(
    '<c:spPr><a:solidFill><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:solidFill></c:spPr>'
  );
  expect(chart.series[0]!.alpha).toBe(0.5);
  expect(renderChart(chart)).toContain('opacity="0.500"');
});

test('an absent alpha keeps the default area opacity', () => {
  const chart = area('<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>');
  expect(chart.series[0]!.alpha).toBeUndefined();
  expect(renderChart(chart)).toContain('opacity="0.350"');
});
