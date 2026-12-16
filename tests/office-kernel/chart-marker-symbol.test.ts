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

function lineSeries(marker = '') {
  return (
    `<c:ser><c:tx><c:v>S</c:v></c:tx>` +
    `<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>` +
    `<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>` +
    (marker ? `<c:marker>${marker}</c:marker>` : '') +
    `</c:ser>`
  );
}

function renderChart(chart: ReturnType<typeof parseChart>): string {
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
        chartView: chart!
      }
    ]
  };
  return renderSvg(list);
}

function chartFor(marker: string) {
  return parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${lineSeries(marker)}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`
    )
  )!;
}

test('a square marker draws a rect, not a circle', () => {
  const chart = chartFor('<c:symbol val="square"/><c:size val="9"/>');
  expect(chart.markerSymbol).toBe('square');
  const svg = renderChart(chart);
  expect(svg).toMatch(/<rect [^>]*fill="#[0-9a-f]{6}"/i);
  expect(svg).not.toMatch(/<circle [^>]*r="4"/);
});

test('a diamond marker draws a polygon', () => {
  const chart = chartFor('<c:symbol val="diamond"/>');
  expect(chart.markerSymbol).toBe('diamond');
  expect(renderChart(chart)).toContain('<polygon');
});

test('a declared size scales the marker', () => {
  const chart = chartFor('<c:symbol val="circle"/><c:size val="9"/>');
  // 9pt -> 12px diameter -> r=6.
  expect(chart.markerSizePt).toBe(9);
  expect(renderChart(chart)).toContain('r="6.00"');
});

test('no marker element falls back to the default circle', () => {
  const chart = chartFor('');
  expect(chart.markerSymbol).toBeUndefined();
  expect(renderChart(chart)).toContain('r="4.00"');
});
