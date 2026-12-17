import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:trendline/c:trendlineType can be linear, exp, log, poly, power or movingAvg.
// The renderer only drew a linear fit and dropped every other type, so a
// polynomial or exponential trendline silently vanished from the chart.
const chartXml = (values: number[], trendline: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache>' +
        values.map((_, i) => `<c:pt idx="${i}"><c:v>C${i}</c:v></c:pt>`).join('') +
        '</c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache>' +
        values.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('') +
        '</c:numCache></c:numRef></c:val>' +
        trendline +
        '</c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:lineChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="10"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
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

const fitPolylines = (svg: string) =>
  [...svg.matchAll(/<polyline [^>]*stroke-dasharray="6 3"/g)].length;

const trendline = (type: string, extra = '') =>
  `<c:trendline><c:trendlineType val="${type}"/>${extra}</c:trendline>`;

test('a polynomial trendline draws a fit line', () => {
  const plain = fitPolylines(renderChart(parseChart(chartXml([1, 4, 9, 16], ''))!));
  const withTrend = fitPolylines(
    renderChart(parseChart(chartXml([1, 4, 9, 16], trendline('poly', '<c:order val="2"/>')))!)
  );
  expect(withTrend).toBe(plain + 1);
});

test('an exponential trendline draws a fit line', () => {
  const plain = fitPolylines(renderChart(parseChart(chartXml([1, 2, 4, 8], ''))!));
  const withTrend = fitPolylines(
    renderChart(parseChart(chartXml([1, 2, 4, 8], trendline('exp')))!)
  );
  expect(withTrend).toBe(plain + 1);
});

test('a moving-average trendline draws a fit line', () => {
  const plain = fitPolylines(renderChart(parseChart(chartXml([1, 3, 2, 5, 4], ''))!));
  const withTrend = fitPolylines(
    renderChart(
      parseChart(chartXml([1, 3, 2, 5, 4], trendline('movingAvg', '<c:period val="2"/>')))!
    )
  );
  expect(withTrend).toBe(plain + 1);
});

test('a logarithmic trendline draws a fit line', () => {
  const plain = fitPolylines(renderChart(parseChart(chartXml([1, 2, 3, 4], ''))!));
  const withTrend = fitPolylines(
    renderChart(parseChart(chartXml([1, 2, 3, 4], trendline('log')))!)
  );
  expect(withTrend).toBe(plain + 1);
});

test('a power trendline draws a fit line', () => {
  const plain = fitPolylines(renderChart(parseChart(chartXml([1, 2, 3, 4], ''))!));
  const withTrend = fitPolylines(
    renderChart(parseChart(chartXml([1, 2, 3, 4], trendline('power')))!)
  );
  expect(withTrend).toBe(plain + 1);
});
