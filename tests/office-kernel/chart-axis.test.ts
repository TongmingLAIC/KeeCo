import { expect, test } from 'vitest';
import { utf8Encode } from '../../packages/plugins/src/modules/office/kernel/src/bytes.js';
import {
  chartAxisScale,
  chartLayout
} from '../../packages/plugins/src/modules/office/kernel/src/chart-layout.js';
import {
  parseChart,
  type DisplayChart
} from '../../packages/plugins/src/modules/office/kernel/src/render-chart.js';
import { renderSvg } from '../../packages/plugins/src/modules/office/kernel/src/render-svg.js';
import type { DisplayList } from '../../packages/plugins/src/modules/office/kernel/src/render-tree.js';
import { parseXml } from '../../packages/plugins/src/modules/office/kernel/src/xml.js';

function chartXml(plot: string, chart = '', space = '') {
  return parseXml(
    utf8Encode(
      `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${space}<c:chart>${chart}<c:plotArea>${plot}</c:plotArea></c:chart></c:chartSpace>`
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

const valueAxis = `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="8000"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:tickLblPos val="nextTo"/><c:majorUnit val="2000"/></c:valAx>`;
const categoryAxis = `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/></c:catAx>`;

function renderChart(chart: DisplayChart, width = 600, height = 360): string {
  const list: DisplayList = {
    slideId: 'chart',
    width,
    height,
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
        width,
        height,
        chartView: chart
      }
    ]
  };
  return renderSvg(list);
}

test('parses axis scale, data labels and gridlines from chart XML', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}${valueAxis}`
    )
  )!;
  expect(chart.showValues).toBe(false);
  expect(chart.valueAxis).toMatchObject({
    min: 0,
    max: 8000,
    majorUnit: 2000,
    visible: true,
    showGridlines: true
  });
  const pie = parseChart(
    chartXml(
      `<c:pieChart><c:varyColors val="1"/>${series([35, 28, 22, 15], ['A', 'B', 'C', 'D'])}<c:dLbls><c:showPercent val="1"/></c:dLbls></c:pieChart>`
    )
  )!;
  expect(pie.showPercent).toBe(true);
  expect(pie.showValues).toBe(false);
  const disabled = parseChart(
    chartXml(
      `<c:pieChart><c:varyColors val="1"/>${series([35, 28, 22, 15], ['A', 'B', 'C', 'D'])}<c:dLbls><c:showVal val="0"/><c:showPercent val="0"/></c:dLbls></c:pieChart>`
    )
  )!;
  expect(disabled.showPercent).toBe(false);
  const unlabeled = parseChart(
    chartXml(
      `<c:pieChart><c:varyColors val="1"/>${series([35, 28, 22, 15], ['A', 'B', 'C', 'D'])}</c:pieChart>`
    )
  )!;
  expect(unlabeled.showPercent).toBe(true);
});

test('derives nice axis ticks from values and explicit bounds', () => {
  expect(chartAxisScale([4200, 5100, 6300]).ticks).toEqual([
    0, 1000, 2000, 3000, 4000, 5000, 6000, 7000
  ]);
  expect(chartAxisScale([1200, 1450, 1380, 1720, 2100, 2450, 5800]).max).toBe(7000);
  expect(chartAxisScale([-4, 2, 0]).ticks).toEqual([-4, -2, 0, 2]);
  expect(chartAxisScale([5], { min: 0, max: 100, majorUnit: 25 }).ticks).toEqual([
    0, 25, 50, 75, 100
  ]);
  const guarded = chartAxisScale([100], { min: 0, max: 100, majorUnit: 1e-9 });
  expect(guarded.ticks.length).toBeLessThanOrEqual(201);
});

test('renders value-axis labels and gridlines for column charts', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}${valueAxis}`
    )
  )!;
  const svg = renderChart(chart);
  for (const label of ['0', '2000', '4000', '6000', '8000']) {
    expect(svg).toContain(`>${label}</text>`);
  }
  expect(svg.match(/stroke="#E2E8F0"/g)).toHaveLength(4);
  expect(svg).toContain('stroke="#94A3B8"');
});

test('renders line markers and value-axis labels', () => {
  const chart = parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${series([1200, 1300, 1250, 1400, 1500, 1600], ['1月', '2月', '3月', '4月', '5月', '6月'])}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>${categoryAxis}${valueAxis}`
    )
  )!;
  const svg = renderChart(chart);
  expect(svg.match(/<circle cx="[\d.]+" cy="[\d.]+" r="4\.00"/g)).toHaveLength(6);
  expect(svg).toContain('>2000</text>');
  const hidden = parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${series([1200, 1300, 1250, 1400, 1500, 1600], ['1月', '2月', '3月', '4月', '5月', '6月'])}<c:marker><c:symbol val="none"/></c:marker><c:axId val="1"/><c:axId val="2"/></c:lineChart>${categoryAxis}${valueAxis}`
    )
  )!;
  expect(hidden.showMarkers).toBe(false);
  expect(renderChart(hidden)).not.toContain('r="4"');
});

test('renders value-axis labels for horizontal bar charts', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="bar"/>${series([-4, 2, 0], ['甲', '乙', '丙'])}<c:axId val="1"/><c:axId val="2"/></c:barChart><c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorGridlines/><c:tickLblPos val="nextTo"/></c:valAx>`
    )
  )!;
  const svg = renderChart(chart);
  for (const label of ['-4', '-2', '0', '2']) expect(svg).toContain(`>${label}</text>`);
  expect(svg).toContain('stroke="#E2E8F0"');
});

test.each([
  "'Budget #REF!'!$A$1",
  "'Budget''s #REF!'!$A$1",
  '[Budget #REF!.xlsx]Data!$A$1',
  'IF(TRUE,5,"#REF!")'
])('keeps chart data when #REF! is literal text in %s', (formula) => {
  const data = series([5], ['Q1']).replace('<c:numRef>', `<c:numRef><c:f>${formula}</c:f>`);
  const chart = parseChart(chartXml(`<c:barChart>${data}</c:barChart>`))!;
  expect(chart.series[0]).toMatchObject({ values: [5], broken: false });
  expect(chart.deletedSources).toBeUndefined();
  expect(renderChart(chart)).not.toContain('数据源已删除');
});

test('detects reference errors after quoted formula text', () => {
  const data = series([5], ['Q1']).replace(
    '<c:numRef>',
    `<c:numRef><c:f>IF("#REF!"="#REF!",#REF!$A$1,'Budget #REF!'!$A$1)</c:f>`
  );
  const chart = parseChart(chartXml(`<c:barChart>${data}</c:barChart>`))!;
  expect(chart.series[0]).toMatchObject({ values: [], broken: true });
  expect(chart.deletedSources).toEqual(['系列 1']);
});

test('reports a deleted title source while keeping healthy series drawable', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart>${series([5], ['Q1'])}</c:barChart>`,
      '<c:title><c:tx><c:strRef><c:f>#REF!$A$1</c:f><c:strCache><c:pt idx="0"><c:v>Stale title</c:v></c:pt></c:strCache></c:strRef></c:tx></c:title>'
    )
  )!;
  expect(chart.title).toBeUndefined();
  expect(chart.titleSourceDeleted).toBe(true);
  expect(chart.deletedSources).toBeUndefined();
  expect(chart.series[0]).toMatchObject({ values: [5], broken: false });
  const svg = renderChart(chart);
  expect(svg).toContain('标题数据源已删除');
  expect(svg).not.toContain('Stale title');
});

test('a deleted source sheet drops the series data and names the affected series', () => {
  // The broken series keeps Excel's cached values in the file, but they are a
  // historical snapshot: the renderer never draws them, and the chart says
  // which series lost its data source instead.
  const broken =
    `<c:ser><c:idx val="0"/><c:order val="0"/>` +
    `<c:tx><c:strRef><c:f>Summary!$B$1</c:f><c:strCache><c:pt idx="0"><c:v>销售额</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
    `<c:cat><c:numRef><c:f>Report!$A$2:$A$4</c:f></c:numRef></c:cat>` +
    `<c:val><c:numRef><c:f>#REF!$B$2:$B$4</c:f><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>11</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`;
  const healthy =
    `<c:ser><c:idx val="1"/><c:order val="1"/>` +
    `<c:tx><c:strRef><c:f>Report!$B$1</c:f><c:strCache><c:pt idx="0"><c:v>库存</c:v></c:pt></c:strCache></c:strRef></c:tx>` +
    `<c:cat><c:numRef><c:f>Report!$A$2:$A$4</c:f></c:numRef></c:cat>` +
    `<c:val><c:numRef><c:f>Report!$B$2:$B$4</c:f><c:numCache><c:ptCount val="3"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt><c:pt idx="2"><c:v>7</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`;
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${broken}${healthy}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}${valueAxis}`
    )
  )!;
  expect(chart.deletedSources).toEqual(['销售额']);
  expect(chart.series[0]).toMatchObject({ name: '销售额', values: [], broken: true });
  expect(chart.series[1]).toMatchObject({ name: '库存', values: [3, 5, 7] });
  const svg = renderChart(chart);
  expect(svg).toContain('历史快照：数据源已删除，不再更新');
  expect(svg).toContain('受影响系列：销售额');
  // The cached snapshot never passes for current data, the healthy series does.
  expect(svg).not.toContain('>11<');
  expect(svg).toContain('>3</text>');
});

test('hides value-axis labels for a deleted axis and omits undeclared gridlines', () => {
  const deleted = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="8000"/></c:scaling><c:delete val="1"/><c:axPos val="l"/><c:majorGridlines/><c:tickLblPos val="none"/><c:majorUnit val="2000"/></c:valAx>`
    )
  )!;
  const svg = renderChart(deleted);
  expect(svg).not.toContain('>8000</text>');
  expect(svg).toContain('stroke="#E2E8F0"');
  const plain = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 6300, 6300])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="8000"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:tickLblPos val="nextTo"/><c:majorUnit val="2000"/></c:valAx>`
    )
  )!;
  expect(plain.valueAxis?.showGridlines).toBe(false);
  expect(renderChart(plain)).not.toContain('stroke="#E2E8F0"');
});

test('renders pie percentages and hides them when labels are disabled', () => {
  const pie = (labels: string) =>
    parseChart(
      chartXml(
        `<c:pieChart><c:varyColors val="1"/>${series([35, 28, 22, 15], ['A', 'B', 'C', 'D'])}${labels}</c:pieChart>`
      )
    )!;
  const svg = renderChart(pie('<c:dLbls><c:showPercent val="1"/></c:dLbls>'));
  for (const label of ['35%', '28%', '22%', '15%']) expect(svg).toContain(`>${label}</text>`);
  const defaulted = renderChart(pie(''));
  expect(defaulted).toContain('>35%</text>');
  const disabled = renderChart(
    pie('<c:dLbls><c:showVal val="0"/><c:showPercent val="0"/></c:dLbls>')
  );
  expect(disabled).not.toMatch(/>\d+(?:\.\d+)?%</);
});

test('reserves space for horizontal value-axis labels', () => {
  const scale = chartAxisScale([1, 2]);
  const layout = chartLayout(
    400,
    200,
    'bar',
    undefined,
    ['甲', '乙'],
    [{ name: '系列 1', values: [1, 2] }],
    false,
    false,
    scale
  );
  expect(layout.bottom).toBeGreaterThanOrEqual(24);
  expect(layout.plotHeight).toBeLessThan(176);
});

test('reads line colors and widths from a:ln', () => {
  const lineSeries = (values: number[], categories: string[], color: string) =>
    `<c:ser><c:tx><c:v>Users</c:v></c:tx><c:spPr><a:ln w="31750"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr><c:cat><c:strRef><c:strCache>${categories
      .map((category, index) => `<c:pt idx="${index}"><c:v>${category}</c:v></c:pt>`)
      .join('')}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache>${values
      .map((value, index) => `<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`)
      .join(
        ''
      )}</c:numCache></c:numRef></c:val><c:marker><c:symbol val="circle"/><c:size val="6"/></c:marker></c:ser>`;
  const chart = parseChart(
    chartXml(
      `<c:lineChart><c:grouping val="standard"/>${lineSeries(
        [1200, 1450, 1380, 1720, 2100, 2450],
        ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'],
        '06B6D4'
      )}<c:axId val="1"/><c:axId val="2"/></c:lineChart>${categoryAxis}${valueAxis}`
    )
  )!;
  expect(chart.series[0]).toMatchObject({ color: '#06B6D4', width: 2.5 });
  const svg = renderChart(chart);
  expect(svg).toContain('stroke="#06B6D4"');
  expect(svg).toContain('stroke-width="3.33"');
  expect(svg).not.toContain('stroke="#FFFFFF" stroke-width="1.5"');
});

test('renders per-point pie labels and per-point overrides', () => {
  const point = (index: number) =>
    `<c:dLbl><c:idx val="${index}"/><c:showVal val="0"/><c:showCatName val="0"/><c:showPercent val="1"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr></a:p></c:txPr></c:dLbl>`;
  const chart = parseChart(
    chartXml(
      `<c:pieChart><c:varyColors val="1"/>${series([35, 28, 22, 15], ['A', 'B', 'C', 'D'])}<c:dLbls>${point(0)}${point(1)}${point(2)}${point(3)}</c:dLbls><c:dLbls><c:showCatName val="1"/><c:showPercent val="1"/></c:dLbls></c:pieChart>`
    )
  )!;
  expect(chart.pointLabels?.[0]).toMatchObject({
    showPercent: true,
    showCategoryName: false
  });
  const svg = renderChart(chart);
  for (const label of ['35%', '28%', '22%', '15%']) expect(svg).toContain(`>${label}</text>`);
  expect(svg).not.toContain('A ·');
});

test('reads chart text styles for axis and category labels', () => {
  const styledValueAxis = `<c:valAx><c:axId val="2"/><c:scaling><c:min val="0"/><c:max val="7000"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E2E8F0"/></a:solidFill></a:ln></c:spPr></c:majorGridlines><c:tickLblPos val="nextTo"/><c:spPr><a:ln w="12700"><a:solidFill><a:srgbClr val="888888"/></a:solidFill></a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr></a:p></c:txPr></c:valAx>`;
  const styledCategoryAxis = `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:tickLblPos val="nextTo"/><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200"><a:solidFill><a:srgbClr val="64748B"/></a:solidFill><a:latin typeface="Arial"/></a:defRPr></a:pPr></a:p></c:txPr></c:catAx>`;
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 5800, 6500])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${styledCategoryAxis}${styledValueAxis}`
    )
  )!;
  expect(chart.axisLabelStyle).toMatchObject({
    fontSizePt: 12,
    color: '#64748B',
    fontFamily: 'Arial'
  });
  expect(chart.categoryLabelStyle).toMatchObject({ fontSizePt: 12, color: '#64748B' });
  expect(chart.axisLineColor).toBe('#888888');
  expect(chart.gridlineColor).toBe('#E2E8F0');
  const svg = renderChart(chart);
  expect(svg).toContain('font-size="16.00"');
  expect(svg).toContain('fill="#64748B"');
  expect(svg).toContain('font-family="Arial, sans-serif"');
  expect(svg).toContain('stroke="#888888"');
});

test('uses the declared gap width for clustered bars', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([4200, 5100, 5800, 6500])}${series([2800, 3150, 3450, 3650])}<c:gapWidth val="150"/><c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}${valueAxis}`
    )
  )!;
  expect(chart.gapWidth).toBe(150);
  const svg = renderChart(chart);
  const widths = [
    ...svg.matchAll(/<rect x="[\d.]+" y="[\d.]+" width="([\d.]+)" height="[\d.]+"/g)
  ].map((match) => Number(match[1]));
  expect(widths.length).toBeGreaterThan(0);
  expect(widths[0]!).toBeGreaterThan(30);
  expect(widths[0]!).toBeLessThan(45);
});

test('rounds and shadows chart areas that request rounded corners', () => {
  const chart = parseChart(
    chartXml(
      `<c:barChart><c:barDir val="col"/>${series([1, 2])}<c:axId val="1"/><c:axId val="2"/></c:barChart>${categoryAxis}${valueAxis}`,
      '',
      '<c:roundedCorners val="1"/><c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></c:spPr>'
    )
  )!;
  expect(chart.roundedCorners).toBe(true);
  chart.background = '#FFFFFF';
  const svg = renderChart(chart);
  expect(svg).toContain('rx="');
  expect(svg).toContain('feDropShadow');
});
