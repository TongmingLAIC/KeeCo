import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// c:chart/c:title is the chart title; c:catAx/c:title and c:valAx/c:title are
// axis captions. The parser searched the whole chartSpace for the first c:title,
// so a chart with only axis captions picked up an axis caption as its title and
// drew it twice (once as the chart title, once as the caption).
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>' +
      '<c:ser><c:tx><c:v>S1</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
      '<c:axId val="1"/><c:axId val="2"/></c:barChart>' +
      '<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>Q1</a:t></a:r></a:p></c:rich></c:tx></c:title></c:catAx>' +
      '<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="2"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="1"/></c:valAx>' +
      '</c:plotArea></c:chart></c:chartSpace>'
  )
);

test('an axis caption is not taken as the chart title', () => {
  const chart = parseChart(chartXml)!;
  expect(chart.title).toBeUndefined();
  expect(chart.categoryAxisTitle).toBe('Q1');
});
