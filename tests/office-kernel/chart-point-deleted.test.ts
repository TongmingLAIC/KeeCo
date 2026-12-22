import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:dPt/c:delete val="1" removes a single point from its series (PowerPoint's
// "delete data point"); the renderer read only fills/explosions from dPt and
// still drew the deleted slice or bar.
const base = (plotOpen: string, plotClose: string, dPt: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea>' +
        plotOpen +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt><c:pt idx="2"><c:v>C</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt><c:pt idx="2"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        dPt +
        '</c:ser>' +
        plotClose +
        '</c:plotArea></c:chart></c:chartSpace>'
    )
  );

const pieXml = (dPt: string) => base('<c:pieChart><c:varyColors val="1"/>', '</c:pieChart>', dPt);
const columnXml = (dPt: string) =>
  base('<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>', '</c:barChart>', dPt);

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

const deletePoint = (index: number) => `<c:dPt><c:idx val="${index}"/><c:delete val="1"/></c:dPt>`;

const paths = (svg: string) => [...svg.matchAll(/<path /g)].length;
const rects = (svg: string) => [...svg.matchAll(/<rect /g)].length;

test('c:dPt/c:delete val="1" removes that pie slice', () => {
  const plain = paths(renderChart(parseChart(pieXml(''))!));
  const removed = paths(renderChart(parseChart(pieXml(deletePoint(1)))!));
  expect(removed).toBe(plain - 1);
});

test('a deleted pie slice is left out of the slice shares', () => {
  // With slice 1 (value 3 of 6) deleted, slices 0 and 2 split the pie evenly:
  // 33.3% and 66.7%, where the un-deleted shares were 16.7/50/33.3.
  const svg = renderChart(parseChart(pieXml(deletePoint(1)))!);
  expect(svg).toContain('33.3%');
  expect(svg).toContain('66.7%');
  expect(svg).not.toContain('50%');
});

test('c:dPt/c:delete val="1" removes that column', () => {
  const plain = rects(renderChart(parseChart(columnXml(''))!));
  const removed = rects(renderChart(parseChart(columnXml(deletePoint(1)))!));
  expect(removed).toBe(plain - 1);
});

test('c:dPt/c:delete val="1" drops that line point', () => {
  // Four points with index 1 deleted: the first point is orphaned and the
  // line runs through 0, 2 and 3.
  const lineXml = (dPt: string) =>
    parseXml(
      utf8Encode(
        '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
          '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
          '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt><c:pt idx="2"><c:v>C</c:v></c:pt><c:pt idx="3"><c:v>D</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
          '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>3</c:v></c:pt><c:pt idx="2"><c:v>2</c:v></c:pt><c:pt idx="3"><c:v>4</c:v></c:pt></c:numCache></c:numRef></c:val>' +
          dPt +
          '</c:ser></c:lineChart></c:plotArea></c:chart></c:chartSpace>'
      )
    );
  const svgWith = renderChart(parseChart(lineXml(deletePoint(1)))!);
  const points = [...svgWith.matchAll(/<polyline points="([^"]+)"/g)].map((m) => m[1]!);
  // The line breaks at the deleted point: one orphan (not drawn) and the
  // 2–3 run.
  expect(points).toHaveLength(1);
  expect(points[0]!.split(' ')).toHaveLength(2);
  // Deleting the last point leaves the 0–2 run connected.
  const tail = renderChart(parseChart(lineXml(deletePoint(3)))!);
  const tailPoints = [...tail.matchAll(/<polyline points="([^"]+)"/g)].map((m) => m[1]!);
  expect(tailPoints).toHaveLength(1);
  expect(tailPoints[0]!.split(' ')).toHaveLength(3);
});
