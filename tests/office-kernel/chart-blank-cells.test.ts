import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// A blank cell has no <c:pt> in the cache. c:dispBlanksAs decides its fate:
// "gap" (the default) breaks the line, "span" connects across it, "zero" plots
// it at zero. The renderer currently plots every blank at zero regardless.
const lineXml = (dispBlanksAs: string) =>
  parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:dispBlanksAs val="${dispBlanksAs}"/><c:plotArea><c:lineChart><c:grouping val="standard"/>` +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:ptCount val="4"/><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt><c:pt idx="2"><c:v>C</c:v></c:pt><c:pt idx="3"><c:v>D</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:ptCount val="4"/><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="2"><c:v>3</c:v></c:pt><c:pt idx="3"><c:v>4</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:lineChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="5"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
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

const polylinePoints = (svg: string) =>
  [...svg.matchAll(/<polyline points="([^"]+)"/g)].map((match) => match[1]!.split(' ').length);

test('a blank value is tracked by its index', () => {
  const chart = parseChart(lineXml('gap'))!;
  expect(chart.series[0]!.blanks).toEqual([1]);
});

test('dispBlanksAs=span connects the line across the blank', () => {
  // A, C, D connect as one three-point line.
  expect(polylinePoints(renderChart(parseChart(lineXml('span'))!))).toEqual([3]);
});

test('dispBlanksAs=gap breaks the line at the blank', () => {
  // A alone, then C–D: the blank splits the line, so the only drawn segment is
  // the two-point C–D run (a single-point A run is not drawn).
  expect(polylinePoints(renderChart(parseChart(lineXml('gap'))!))).toEqual([2]);
});

test('dispBlanksAs=zero plots the blank at zero', () => {
  expect(polylinePoints(renderChart(parseChart(lineXml('zero'))!))).toEqual([4]);
});
