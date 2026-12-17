import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:valAx/c:crosses val="min" pins the category axis to the value axis's
// minimum (the bottom edge) even when every value is negative. The all-negative
// autoZero rule moved it to the top; crosses=min must override that.
const chartXml = (crosses: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>-1</c:v></c:pt><c:pt idx="1"><c:v>-3</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
        '</c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:crosses val="${crosses}"/></c:valAx>` +
        '</c:plotArea></c:chart></c:chartSpace>'
    )
  );

function renderChart(chart: NonNullable<ReturnType<typeof parseChart>>): string {
  const list: DisplayList = {
    slideId: 'chart',
    width: 400,
    height: 300,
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
        width: 400,
        height: 300,
        chartView: chart
      }
    ]
  };
  return renderSvg(list);
}

const categoryAxisY = (svg: string): number | undefined => {
  const lines = [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)];
  const horizontals = lines
    .filter((m) => m[2] === m[4])
    .map((m) => ({ x1: Number(m[1]), x2: Number(m[3]), y: Number(m[2]) }));
  return horizontals.sort((a, b) => b.x2 - b.x1 - (a.x2 - a.x1))[0]?.y;
};

test('all-negative with crosses=min keeps the category axis at the bottom', () => {
  const svg = renderChart(parseChart(chartXml('min'))!);
  expect(categoryAxisY(svg)!).toBeGreaterThan(200);
});

test('all-negative with autoZero still puts the category axis at the top', () => {
  const svg = renderChart(parseChart(chartXml('autoZero'))!);
  expect(categoryAxisY(svg)!).toBeLessThan(120);
});
