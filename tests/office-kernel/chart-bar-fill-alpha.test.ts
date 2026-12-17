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

const alphaFill =
  '<c:spPr><a:solidFill><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:solidFill></c:spPr>';
const plainFill = '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>';

const chart = (dir: string, spPr: string) =>
  parseChart(
    chartXml(
      `<c:barChart><c:barDir val="${dir}"/>${series(spPr)}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
    )
  )!;

test('a column bar honours the series alpha', () => {
  expect(renderChart(chart('col', alphaFill))).toMatch(
    /<rect [^>]*fill="#FF0000" opacity="0\.500"/
  );
});

test('a horizontal bar honours the series alpha', () => {
  expect(renderChart(chart('bar', alphaFill))).toMatch(
    /<rect [^>]*fill="#FF0000" opacity="0\.500"/
  );
});

test('a bar without alpha draws no opacity', () => {
  expect(renderChart(chart('col', plainFill))).not.toMatch(/<rect [^>]*fill="#FF0000" opacity=/);
});
