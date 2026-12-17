import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:chartSpace/c:txPr carries the chart-wide default text style (the font and
// size PowerPoint applies to axis labels, data labels and the legend when they
// set none of their own). The parser read only the ink colour from it, so the
// default font never reached the labels.
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
      '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>' +
      '</c:ser>' +
      '</c:barChart>' +
      '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>' +
      '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
      '</c:plotArea></c:chart>' +
      '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1800"><a:latin typeface="Georgia"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>' +
      '</c:chartSpace>'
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

test('chartSpace txPr font reaches axis labels', () => {
  const svg = renderChart(parseChart(chartXml)!);
  expect(svg).toContain('Georgia');
});

test('a per-part txPr font still overrides the chart-wide default', () => {
  const perPart = parseXml(
    utf8Encode(
      '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
        '<c:ser><c:tx><c:v>S1</c:v></c:tx>' +
        '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
        '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val>' +
        '</c:ser>' +
        '</c:barChart>' +
        '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000"><a:latin typeface="Courier"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr></c:catAx>' +
        '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="4"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
        '</c:plotArea></c:chart>' +
        '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1800"><a:latin typeface="Georgia"/></a:defRPr></a:pPr><a:endParaRPr lang="zh-CN"/></a:p></c:txPr>' +
        '</c:chartSpace>'
    )
  );
  const svg = renderChart(parseChart(perPart)!);
  expect(svg).toContain('Courier');
  expect(svg).toContain('Georgia');
});
