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

const series = (smooth: string) =>
  `<c:ser><c:tx><c:v>S</c:v></c:tx>${smooth}` +
  `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt><c:pt idx="2"><c:v>C</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt><c:pt idx="2"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>` +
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

const line = (smooth: string) =>
  parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${series(smooth)}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
    )
  )!;

test('a smoothed line series draws a curved path', () => {
  const chart = line('<c:smooth val="1"/>');
  expect(chart.series[0]!.smooth).toBe(true);
  const svg = renderChart(chart);
  expect(svg).toMatch(/<path [^>]*stroke="#4F81BD"/);
  expect(svg).toMatch(/<path d="M[^"]*C/);
  expect(svg).not.toMatch(/<polyline [^>]*stroke="#4F81BD"/);
});

test('a line series without smooth keeps straight segments', () => {
  const chart = line('');
  expect(chart.series[0]!.smooth).toBeUndefined();
  const svg = renderChart(chart);
  expect(svg).toMatch(/<polyline [^>]*stroke="#4F81BD"/);
});

test('smooth=0 keeps straight segments', () => {
  const chart = line('<c:smooth val="0"/>');
  expect(chart.series[0]!.smooth).toBe(false);
  const svg = renderChart(chart);
  expect(svg).toMatch(/<polyline [^>]*stroke="#4F81BD"/);
});
