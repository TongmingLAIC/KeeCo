import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:errBars/c:spPr/a:ln gives the whisker its own line colour, distinct from
// the series colour.
const chartXml = (errSpPr: string) =>
  parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:spPr><a:ln><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln></c:spPr>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>3</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        `<c:errBars><c:errValType val="fixedVal"/><c:val val="1"/>${errSpPr}</c:errBars>` +
        '</c:ser>' +
        '<c:axId val="1"/><c:axId val="2"/></c:lineChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="6"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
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

// The whisker stem is the vertical line at the point's marker x.
const stemStroke = (svg: string): string | undefined => {
  const marker = /<circle cx="([\d.]+)"/.exec(svg);
  if (!marker) return undefined;
  const x = marker[1];
  const stem = [
    ...svg.matchAll(/<line x1="([\d.]+)"[^>]*y2="([\d.]+)" stroke="(#[0-9A-Fa-f]{6})"/g)
  ].find((m) => m[1] === x && m[1] === /x2="([\d.]+)"/.exec(m[0])?.[1]);
  return stem?.[3];
};

test('c:errBars/c:spPr/a:ln colours the whisker', () => {
  const withStyle = renderChart(
    parseChart(
      chartXml('<c:spPr><a:ln><a:solidFill><a:srgbClr val="00B050"/></a:solidFill></a:ln></c:spPr>')
    )!
  );
  expect(stemStroke(withStyle)).toBe('#00B050');
});
