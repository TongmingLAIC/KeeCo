import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import { parseChart } from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

// A series name can be a plain c:tx/c:v, a c:tx/c:strRef/c:strCache, or rich
// text c:tx/c:rich/a:p/a:r/a:t. The parser handled the first two but fell back
// to "系列 N" for a rich-text name, dropping the author's label from the legend.
const chartXml = parseXml(
  utf8Encode(
    '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:chart><c:plotArea><c:lineChart><c:grouping val="standard"/>' +
      '<c:ser><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Revenue</a:t></a:r></a:p></c:rich></c:tx>' +
      '<c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>A</c:v></c:pt></c:strCache></c:strRef></c:cat>' +
      '<c:val><c:numRef><c:numCache><c:pt idx="0"><c:v>1</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>' +
      '</c:lineChart></c:plotArea></c:chart></c:chartSpace>'
  )
);

test('a rich-text series name reaches the legend', () => {
  const chart = parseChart(chartXml)!;
  expect(chart.series[0]?.name).toBe('Revenue');
});
