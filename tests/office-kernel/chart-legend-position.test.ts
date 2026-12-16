import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

function chartXml(plot: string, legend = '') {
  return parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea>${plot}</c:plotArea>${legend}</c:chart></c:chartSpace>`
    )
  );
}

const categories =
  '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>';
const series = (name: string, a: number, b: number) =>
  `<c:ser><c:tx><c:v>${name}</c:v></c:tx>${categories}` +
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

const chart = (legend: string) =>
  parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series('S1', 1, 2)}${series('S2', 2, 1)}<c:axId val="1"/><c:axId val="2"/></c:barChart>`,
      legend
    )
  )!;

// The legend text sits at a distinct y; top puts it near the chart top, bottom
// near the chart bottom.
const legendY = (svg: string) => {
  const match = /<text x="[^"]+" y="([\d.]+)"[^>]*>S1 · S2<\/text>/.exec(svg);
  return match ? Number(match[1]) : undefined;
};

test('a bottom legend sits near the chart bottom', () => {
  const y = legendY(renderChart(chart('<c:legend><c:legendPos val="b"/></c:legend>')));
  expect(y).toBeDefined();
  expect(y!).toBeGreaterThan(300);
});

test('a top legend sits near the chart top', () => {
  const y = legendY(renderChart(chart('<c:legend><c:legendPos val="t"/></c:legend>')));
  expect(y).toBeDefined();
  expect(y!).toBeLessThan(60);
});

test('legendPos defaults to bottom when unset', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${series('S1', 1, 2)}${series('S2', 2, 1)}<c:axId val="1"/><c:axId val="2"/></c:barChart>`,
      '<c:legend/>'
    )
  )!;
  expect(chart.legendPosition).toBe('bottom');
});
