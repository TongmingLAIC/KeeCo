import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// When every value is negative, PowerPoint's category axis crosses the value
// axis at zero, so it rides the top of the plot instead of the bottom edge.
const chartXml = (values: number[]) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache>' +
        values.map((_, i) => `<c:pt idx="${i}"><c:v>C${i}</c:v></c:pt>`).join('') +
        '</c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache>' +
        values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('') +
        '</c:numCache></c:numRef></c:val>' +
        '</c:ser>' +
        '</c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:crosses val="autoZero"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:crosses val="autoZero"/></c:valAx>' +
        '</c:plotArea></c:chart></c:chartSpace>'
    )
  );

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

// The category-axis line is the horizontal line at the bottom of the plot; the
// value-axis line is the vertical line at the left.
const categoryAxisY = (svg: string): number | undefined => {
  // The category axis spans the plot width; pick the horizontal line whose x1=left.
  const lines = [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)];
  const horizontals = lines
    .filter((m) => m[2] === m[4])
    .map((m) => ({ x1: Number(m[1]), x2: Number(m[3]), y: Number(m[2]) }));
  // The category axis is the widest horizontal line.
  return horizontals.sort((a, b) => b.x2 - b.x1 - (a.x2 - a.x1))[0]?.y;
};

test('an all-negative column chart puts the category axis at the zero line (top)', () => {
  const svg = renderChart(parseChart(chartXml([-1, -3, -2]))!);
  // The zero line sits at the top of the plot (~y=40), not the bottom (~y=320).
  expect(categoryAxisY(svg)!).toBeLessThan(120);
});

test('an all-negative column chart puts its category labels at the top too', () => {
  const svg = renderChart(parseChart(chartXml([-1, -3, -2]))!);
  const match = /<text x="[\d.]+" y="([\d.]+)"[^>]*>C0<\/text>/.exec(svg);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(120);
});

test('an all-positive column chart keeps the category axis at the bottom', () => {
  const svg = renderChart(parseChart(chartXml([1, 3, 2]))!);
  expect(categoryAxisY(svg)!).toBeGreaterThan(200);
});

test('a mixed-sign column chart keeps the category axis at the bottom', () => {
  const svg = renderChart(parseChart(chartXml([-1, 3, -2]))!);
  expect(categoryAxisY(svg)!).toBeGreaterThan(200);
});
