import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:dPt/c:marker overrides the marker for a single line point (symbol/size).
// The renderer used one marker symbol/size for the whole series, so a point
// with its own c:dPt/c:marker drew like every other point.
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
      '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
      '<c:marker><c:symbol val="circle"/><c:size val="5"/></c:marker>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
      '<c:dPt><c:idx val="1"/><c:marker><c:symbol val="triangle"/><c:size val="12"/></c:marker></c:dPt>' +
      '</c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>'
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

test('a per-point c:dPt marker draws as a triangle', () => {
  const svg = renderChart(parseChart(chartXml)!);
  // The overridden point is a polygon (triangle); the other is a circle.
  expect(svg).toContain('<polygon');
  expect(svg).toContain('<circle');
});
