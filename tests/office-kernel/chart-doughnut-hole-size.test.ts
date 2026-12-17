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
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val>` +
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

const doughnut = (hole: string) =>
  parseChart(
    chartXml(`<c:doughnutChart><c:varyColors val="1"/>${series}${hole}</c:doughnutChart>`)
  )!;

test('c:holeSize drives the doughnut inner radius', () => {
  const chart = doughnut('<c:holeSize val="75"/>');
  expect(chart.holeSizePercent).toBe(75);
  // inner = 0.75 * r; r = min(plot w, h)/2 - 2 = 170 → inner 127.5.
  const svg = renderChart(chart);
  expect(svg).toContain('127.5');
});

test('an absent holeSize keeps the default inner radius', () => {
  const chart = doughnut('');
  expect(chart.holeSizePercent).toBeUndefined();
  // inner = 0.45 * 170 = 76.5.
  expect(renderChart(chart)).toContain('76.5');
});
