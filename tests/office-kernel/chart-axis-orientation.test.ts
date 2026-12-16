import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:scaling/c:orientation val="maxMin" reverses the axis: the value axis runs
// top-to-bottom, the category axis right-to-left.
const chartXml = (valueOrientation: string, catOrientation: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
        `<c:axId val="1"/><c:axId val="2"/>` +
        `</c:barChart><c:catAx><c:axId val="1"/><c:scaling><c:orientation val="${catOrientation}"/></c:scaling><c:delete val="0"/><c:axPos val="b"/></c:catAx>` +
        `<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="${valueOrientation}"/></c:scaling><c:delete val="0"/><c:axPos val="l"/></c:valAx>` +
        `</c:plotArea></c:chart></c:chartSpace>`
    )
  );

test('a reversed value axis reads as reversed', () => {
  const chart = parseChart(chartXml('maxMin', 'minMax'))!;
  expect(chart.valueAxis?.reversed).toBe(true);
});

test('an ascending value axis is not reversed', () => {
  const chart = parseChart(chartXml('minMax', 'minMax'))!;
  expect(chart.valueAxis?.reversed).toBe(false);
});

test('a reversed category axis reads as reversed', () => {
  const chart = parseChart(chartXml('minMax', 'maxMin'))!;
  expect(chart.categoriesReversed).toBe(true);
});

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

const firstBarY = (svg: string) => {
  const match = /<rect x="[\d.]+" y="([\d.]+)"[^>]*height="[\d.]+" fill="#/.exec(svg);
  return match ? Number(match[1]) : undefined;
};

test('a reversed value axis puts the tall bar at the top', () => {
  const forward = firstBarY(renderChart(parseChart(chartXml('minMax', 'minMax'))!))!;
  const reversed = firstBarY(renderChart(parseChart(chartXml('maxMin', 'minMax'))!))!;
  // Category A holds the small value 1. Ascending, its bar sits near the plot
  // bottom; reversed, it sits near the top.
  expect(reversed).toBeLessThan(forward);
});
