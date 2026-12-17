import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import {
  parseChart,
  type DisplayChart
} from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

function chartXml(plot: string, chart = '') {
  return parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart>${chart}<c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>`
    )
  );
}

const series = (values: number[], categories = ['Q1', 'Q2', 'Q3', 'Q4']) => {
  const cats = categories
    .map((category, index) => `<c:pt idx="${index}"><c:v>${category}</c:v></c:pt>`)
    .join('');
  const vals = values
    .map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`)
    .join('');
  return `<c:ser><c:tx><c:v>系列 1</c:v></c:tx><c:cat><c:strRef><c:strCache>${cats}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>${vals}</c:numCache></c:numRef></c:val></c:ser>`;
};

/** A valAx with bold+italic label text (defRPr b="1" i="1"). */
const boldItalicValAx = `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="8000"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:tickLblPos val="nextTo"/><c:majorUnit val="2000"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1" i="1"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill></a:defRPr></a:pPr></a:p></c:txPr></c:valAx>`;
const catAx = `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>`;

function renderChart(chart: DisplayChart): string {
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

test('value-axis labels honour a bold+italic text style', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${catAx}${boldItalicValAx}`
    )
  )!;
  expect(chart.axisLabelStyle).toMatchObject({ bold: true, italic: true });
  const svg = renderChart(chart);
  const tick = svg.match(/<text[^>]*>2000<\/text>/)?.[0] ?? '';
  expect(tick).toContain('font-weight="700"');
  expect(tick).toContain('font-style="italic"');
});

test('a plain axis style emits no bold or italic', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${catAx}<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="8000"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:tickLblPos val="nextTo"/><c:majorUnit val="2000"/></c:valAx>`
    )
  )!;
  const svg = renderChart(chart);
  const tick = svg.match(/<text[^>]*>2000<\/text>/)?.[0] ?? '';
  expect(tick).not.toContain('font-weight');
  expect(tick).not.toContain('font-style');
});

test('the chart title renders italic as well as bold', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([1, 2])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${catAx}<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="2"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/></c:valAx>`,
      '<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:pPr><a:defRPr b="1" i="1"/></a:pPr><a:r><a:t>销售</a:t></a:r></a:p></c:rich></c:tx></c:title>'
    )
  )!;
  const svg = renderChart(chart);
  const title = svg.match(/<text[^>]*>销售<\/text>/)?.[0] ?? '';
  expect(title).toContain('font-weight="700"');
  expect(title).toContain('font-style="italic"');
});
