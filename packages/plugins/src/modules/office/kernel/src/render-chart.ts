import { attr, directChildren, elementsByNs, NS, type XmlElement } from './xml.js';

export type ChartKind = 'bar' | 'column' | 'line' | 'pie' | 'area' | 'doughnut';

export interface DisplayChart {
  kind: ChartKind;
  title?: string | undefined;
  highlightCategory?: string | undefined;
  showValues?: boolean | undefined;
  background?: string | undefined;
  ink?: string | undefined;
  pointColors?: Record<number, string>;
  showLegend?: boolean;
  categories: string[];
  series: Array<{ name: string; values: number[]; color: string }>;
}

export interface DisplaySmartArt {
  nodes: Array<{ text: string; fill: string }>;
}

const PALETTE = ['#4F81BD', '#C0504D', '#9BBB59', '#8064A2', '#4BACC6', '#F79646'];

function xmlText(node: XmlElement | undefined): string {
  if (!node) return '';
  let out = '';
  for (const child of node.children) {
    if (child.kind === 'text') out += child.text;
    else if (child.kind === 'element') out += xmlText(child);
  }
  return out;
}

type ReadChartRange = (formula: string) => string[] | undefined;

function chartValues(host: XmlElement | undefined, readRange?: ReadChartRange): string[] {
  if (!host) return [];
  const points = elementsByNs(host, NS.chart, 'pt');
  const count = elementsByNs(host, NS.chart, 'ptCount')[0];
  if (
    readRange &&
    (!points.length ||
      (count && Number(attr(count, 'val')) !== points.length) ||
      points.some((point, index) => Number(attr(point, 'idx')) !== index))
  ) {
    const formula = elementsByNs(host, NS.chart, 'f')[0];
    const values = formula && readRange(xmlText(formula));
    if (values) return values;
  }
  return points.map((point) => xmlText(directChildren(point, NS.chart, 'v')[0]));
}

type ResolveColor = (fill: XmlElement | undefined) => string | undefined;

function seriesOf(
  plot: XmlElement,
  resolveColor?: ResolveColor,
  readRange?: ReadChartRange
): DisplayChart['series'] {
  return elementsByNs(plot, NS.chart, 'ser')
    .map((series, index) => {
      const tx = elementsByNs(series, NS.chart, 'tx')[0];
      const name =
        chartValues(tx, readRange)[0] ?? xmlText(tx && directChildren(tx, NS.chart, 'v')[0]);
      const values = chartValues(directChildren(series, NS.chart, 'val')[0], readRange)
        .map((item) => Number(item))
        .map((item) => (Number.isFinite(item) ? item : 0));
      const properties = directChildren(series, NS.chart, 'spPr')[0];
      const fill = properties && directChildren(properties, NS.drawing, 'solidFill')[0];
      const color = fill && attr(elementsByNs(fill, NS.drawing, 'srgbClr')[0] ?? fill, 'val');
      return {
        name: name.trim() || `系列 ${index + 1}`,
        values,
        color:
          resolveColor?.(fill) ??
          (color && /^[0-9A-Fa-f]{6}$/.test(color) ? `#${color}` : PALETTE[index % PALETTE.length]!)
      };
    })
    .filter((series) => series.values.length);
}

export function parseChart(
  chartRoot: XmlElement,
  resolveColor?: ResolveColor,
  readRange?: ReadChartRange
): DisplayChart | undefined {
  const plot = elementsByNs(chartRoot, NS.chart, 'plotArea')[0];
  if (!plot) return undefined;
  const kinds: Array<[string, ChartKind]> = [
    ['barChart', 'bar'],
    ['bar3DChart', 'bar'],
    ['lineChart', 'line'],
    ['line3DChart', 'line'],
    ['pieChart', 'pie'],
    ['pie3DChart', 'pie'],
    ['doughnutChart', 'doughnut'],
    ['areaChart', 'area'],
    ['area3DChart', 'area'],
    ['colChart', 'column']
  ];
  let kind: ChartKind | undefined;
  let host: XmlElement | undefined;
  for (const [name, next] of kinds) {
    const node = directChildren(plot, NS.chart, name)[0] ?? elementsByNs(plot, NS.chart, name)[0];
    if (node) {
      kind =
        name === 'barChart' || name === 'bar3DChart'
          ? attr(directChildren(node, NS.chart, 'barDir')[0] ?? node, 'val') === 'col'
            ? 'column'
            : next
          : next;
      host = node;
      break;
    }
  }
  if (!kind || !host) return undefined;
  if (kind === 'bar') {
    const dir = attr(directChildren(host, NS.chart, 'barDir')[0] ?? host, 'val');
    if (dir === 'col') kind = 'column';
  }
  const series = seriesOf(host, resolveColor, readRange);
  if (!series.length) return undefined;
  const firstSeries = elementsByNs(host, NS.chart, 'ser')[0];
  const categoryHost = firstSeries && elementsByNs(firstSeries, NS.chart, 'cat')[0];
  const categories = chartValues(categoryHost, readRange);
  const width = Math.max(...series.map((item) => item.values.length), categories.length);
  const title = xmlText(elementsByNs(chartRoot, NS.chart, 'title')[0]).trim() || undefined;
  const labels = directChildren(host, NS.chart, 'dLbls')[0];
  const valueFlag = labels && directChildren(labels, NS.chart, 'showVal')[0];
  const seriesPaint = firstSeries && directChildren(firstSeries, NS.chart, 'spPr')[0];
  const scheme = (node: XmlElement | undefined) =>
    node && attr(elementsByNs(node, NS.drawing, 'schemeClr')[0] ?? node, 'val');
  const overrides = firstSeries ? directChildren(firstSeries, NS.chart, 'dPt') : [];
  const emphasis =
    overrides.length === 1 &&
    scheme(seriesPaint) === 'accent4' &&
    scheme(overrides[0]) === 'accent1'
      ? directChildren(overrides[0]!, NS.chart, 'idx')[0]
      : undefined;
  const pointColors: Record<number, string> = {};
  for (const point of overrides) {
    const index = directChildren(point, NS.chart, 'idx')[0];
    const fill = elementsByNs(point, NS.drawing, 'solidFill')[0];
    const color = resolveColor?.(fill);
    if (index && color) pointColors[Number(attr(index, 'val'))] = color;
  }
  const props = directChildren(chartRoot, NS.chart, 'spPr')[0];
  const textProps = directChildren(chartRoot, NS.chart, 'txPr')[0];
  return {
    kind,
    title,
    pointColors,
    highlightCategory: emphasis ? categories[Number(attr(emphasis, 'val'))] : undefined,
    showLegend: elementsByNs(chartRoot, NS.chart, 'legend').length > 0,
    background: props && resolveColor?.(directChildren(props, NS.drawing, 'solidFill')[0]),
    ink: textProps && resolveColor?.(elementsByNs(textProps, NS.drawing, 'solidFill')[0]),
    showValues: !!valueFlag && ['1', 'true'].includes(attr(valueFlag, 'val') ?? '1'),
    categories: Array.from({ length: width }, (_, index) => categories[index] || `${index + 1}`),
    series: series.map((item) => ({
      ...item,
      values: Array.from({ length: width }, (_, index) => item.values[index] ?? 0)
    }))
  };
}

export function parseSmartArt(dataRoot: XmlElement): DisplaySmartArt | undefined {
  const points = elementsByNs(dataRoot, NS.diagram, 'pt').filter((point) => {
    const type = attr(point, 'type') ?? 'node';
    return type === 'node' || type === '';
  });
  const nodes = points
    .map((point, index) => {
      const text = xmlText(
        directChildren(point, NS.diagram, 't')[0] ?? elementsByNs(point, NS.drawing, 't')[0]
      ).trim();
      return {
        text: text || `节点 ${index + 1}`,
        fill: PALETTE[index % PALETTE.length]!
      };
    })
    .filter((node) => node.text);
  return nodes.length ? { nodes } : undefined;
}

export function chartHasUnsupportedType(chartRoot: XmlElement): string | undefined {
  const plot = elementsByNs(chartRoot, NS.chart, 'plotArea')[0];
  if (!plot) return 'chart.unknown';
  const names = plot.children
    .filter((child): child is XmlElement => child.kind === 'element')
    .map((child) => child.localName);
  const supported =
    /^(barChart|bar3DChart|lineChart|line3DChart|pieChart|pie3DChart|doughnutChart|areaChart|area3DChart)$/;
  const hit = names.find((name) => name.endsWith('Chart') && !supported.test(name));
  return hit ? `chart.${hit}` : undefined;
}
