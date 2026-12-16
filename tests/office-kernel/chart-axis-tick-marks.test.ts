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
  `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>` +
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

const valAxis = (tickMark: string) =>
  `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/>${tickMark}<c:majorUnit val="1"/></c:valAx>`;

const column = (tickMark: string) =>
  parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series}<c:axId val="1"/><c:axId val="2"/></c:barChart>${valAxis(tickMark)}`
    )
  )!;

test('majorTickMark=none draws no tick stub', () => {
  const chart = column('<c:majorTickMark val="none"/>');
  expect(chart.valueAxis?.majorTickMark).toBe('none');
  // No stub extending left of the value axis (x = 28).
  expect(renderChart(chart)).not.toMatch(/x1="24\.00" y1="[\d.]+" x2="28\.00"/);
});

test('the default tick mark is an outward stub', () => {
  const chart = column('');
  expect(chart.valueAxis?.majorTickMark).toBe('out');
  expect(renderChart(chart)).toMatch(/x1="24\.00" y1="[\d.]+" x2="28\.00"/);
});

test('majorTickMark=cross draws a stub on both sides', () => {
  const chart = column('<c:majorTickMark val="cross"/>');
  // Cross spans from x-4 to x+4.
  expect(renderChart(chart)).toMatch(/x1="24\.00" y1="[\d.]+" x2="32\.00"/);
});
