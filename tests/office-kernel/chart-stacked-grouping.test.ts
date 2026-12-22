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

const categories =
  '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>';
const series = (name: string, a: number, b: number, color: string) =>
  `<c:ser><c:tx><c:v>${name}</c:v></c:tx><c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>${categories}` +
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>${a}</c:v></c:pt><c:pt idx="1"><c:v>${b}</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`;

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

const rectXs = (svg: string) =>
  [...svg.matchAll(/<rect x="([\d.]+)"[^>]*height="[\d.]+" fill="#[0-9A-Fa-f]{6}"/g)].map(
    (match) => match[1]
  );

const bar = (grouping: string, dir = 'col') =>
  parseChart(
    chartXml(
      `<c:barChart><c:barDir val="${dir}"/><c:grouping val="${grouping}"/>` +
        `${series('S1', 1, 1, '111111')}${series('S2', 2, 2, '222222')}` +
        `<c:axId val="1"/><c:axId val="2"/></c:barChart>`
    )
  )!;

test('stacked columns share one x per category', () => {
  const chart = bar('stacked');
  expect(chart.grouping).toBe('stacked');
  // Two categories, each one column shared by both series.
  expect(new Set(rectXs(renderChart(chart))).size).toBe(2);
});

test('clustered columns split each category into one x per series', () => {
  const chart = bar('clustered');
  expect(chart.grouping).toBe('clustered');
  expect(new Set(rectXs(renderChart(chart))).size).toBe(4);
});

test('percentStacked normalises each category to a 100% axis', () => {
  const chart = bar('percentStacked');
  expect(chart.grouping).toBe('percentStacked');
  const svg = renderChart(chart);
  // Two categories, one shared column each.
  expect(new Set(rectXs(svg)).size).toBe(2);
  // The axis tops out at 100%, not at the raw 2-value sums.
  expect(svg).toContain('>100<');
});
