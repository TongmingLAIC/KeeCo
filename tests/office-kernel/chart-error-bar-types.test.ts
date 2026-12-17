import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:errBars/c:errValType picks how the whisker half-length is derived:
// fixedVal reads c:val as absolute units, stdErr uses the series standard
// error, stdDev scales the sample deviation by c:val, percentage scales each
// point by c:val percent. The renderer only read c:val and drew it as absolute
// units, so stdErr drew nothing and stdDev/percentage were mis-scaled.
const chartXml = (values: number[], errBars: string) =>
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
        errBars +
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

const errBars = (type: string, val?: string) =>
  `<c:errBars><c:errValType val="${type}"/>${val !== undefined ? `<c:val val="${val}"/>` : ''}<c:errDir val="y"/></c:errBars>`;

// Vertical whisker stems are the only short x1==x2 lines in a line chart.
const whiskerLengths = (svg: string) =>
  [...svg.matchAll(/<line x1="([\d.]+)" y1="([\d.]+)" x2="([\d.]+)" y2="([\d.]+)"/g)]
    .filter((m) => m[1] === m[3])
    .map((m) => Math.abs(Number(m[4]) - Number(m[2])))
    // Axis tick marks are 4px stubs; the whisker stems are far longer.
    .filter((len) => len > 6 && len < 200);

test('stdErr draws a whisker of the series standard error', () => {
  const svg = renderChart(parseChart(chartXml([1, 2, 3], errBars('stdErr')))!);
  const lengths = whiskerLengths(svg);
  expect(lengths).toHaveLength(3);
  // sample stddev 1, n=3 → stdErr ≈ 0.577 units; each stem ≈ same length.
  expect(lengths[0]!).toBeGreaterThan(0);
  expect(Math.abs(lengths[0]! - lengths[1]!)).toBeLessThan(0.01);
});

test('stdDev scales the sample deviation by c:val', () => {
  const one = whiskerLengths(renderChart(parseChart(chartXml([1, 2, 4], errBars('stdDev', '1')))!));
  const two = whiskerLengths(renderChart(parseChart(chartXml([1, 2, 4], errBars('stdDev', '2')))!));
  expect(two[0]!).toBeGreaterThan(one[0]! * 1.9);
  expect(two[0]!).toBeLessThan(one[0]! * 2.1);
  // Sample deviation of [1,2,4] is ~1.527, not the raw c:val of 1.
  expect(one[0]!).toBeGreaterThan(64 * 1.4);
});

test('percentage scales each point by its own value', () => {
  const lengths = whiskerLengths(
    renderChart(parseChart(chartXml([1, 2, 4], errBars('percentage', '10')))!)
  );
  expect(lengths).toHaveLength(3);
  // 10% of 4 is four times 10% of 1.
  expect(lengths[2]!).toBeGreaterThan(lengths[0]! * 3.5);
});

test('fixedVal keeps reading c:val as absolute units', () => {
  const one = whiskerLengths(
    renderChart(parseChart(chartXml([1, 2, 4], errBars('fixedVal', '1')))!)
  );
  const two = whiskerLengths(
    renderChart(parseChart(chartXml([1, 2, 4], errBars('fixedVal', '2')))!)
  );
  expect(two[0]!).toBeGreaterThan(one[0]! * 1.9);
});
