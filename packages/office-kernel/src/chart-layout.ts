import { OfficeError, type OfficeChartSeries } from './protocol.js';
import { wrapParagraph } from './render-tree.js';
import type { ChartKind, ChartLegendPosition, ChartTextStyle } from './render-chart.js';

export function compactBarLabels(kind: ChartKind, series: OfficeChartSeries[]): boolean {
  const values = series.length === 1 ? series[0]!.values : [];
  return (
    (kind === 'bar' || kind === 'column') &&
    values.length > 0 &&
    values.length <= 8 &&
    values.every((n) => String(n).length <= 8)
  );
}

export interface ChartAxisScale {
  min: number;
  max: number;
  ticks: number[];
}

function niceAxisStep(range: number): number {
  if (!Number.isFinite(range) || range <= 0) return 1;
  const exponent = Math.floor(Math.log10(range));
  const fraction = range / 10 ** exponent;
  const niceFraction = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return niceFraction * 10 ** exponent;
}

/** Smallest "nice" step at least as large as value, using 1/2/2.5/5/10. */
function niceStepAtLeast(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = 10 ** exponent;
  const fraction = value / base;
  const niceFraction =
    fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return niceFraction * base;
}

export function chartAxisScale(
  values: number[],
  axis?: {
    min?: number | undefined;
    max?: number | undefined;
    majorUnit?: number | undefined;
    logBase?: number | undefined;
  }
): ChartAxisScale {
  if (axis?.logBase !== undefined && axis.logBase >= 2) {
    return logAxisScale(values, axis.logBase, axis.min, axis.max);
  }
  let dataMin = 0;
  let dataMax = 0;
  for (const value of values) {
    dataMin = Math.min(dataMin, value);
    dataMax = Math.max(dataMax, value);
  }
  let min = axis?.min ?? dataMin;
  let max = axis?.max ?? dataMax;
  if (!Number.isFinite(min)) min = 0;
  if (!Number.isFinite(max)) max = min + 1;
  if (min === max) max = min + 1;
  const magnitude = Math.max(Math.abs(min), Math.abs(max)) || 1;
  const span = max - min;
  const autoStep = Number.isFinite(span)
    ? niceAxisStep(Math.max(1e-6, span / 4))
    : niceAxisStep(Math.max(1e-6, (max / magnitude - min / magnitude) / 4)) * magnitude;
  let step = axis?.majorUnit && axis.majorUnit > 0 ? axis.majorUnit : autoStep;
  if (!Number.isFinite(step) || step <= 0) step = autoStep;
  if (axis?.min === undefined && axis?.max === undefined && dataMin >= 0) {
    // PowerPoint's automatic value axis targets about seven major ticks and
    // keeps roughly 5% headroom above the largest value before rounding up.
    const autoMax = dataMax > 0 ? dataMax : 1;
    step =
      axis?.majorUnit && axis.majorUnit > 0
        ? axis.majorUnit
        : niceStepAtLeast(Math.max(1e-6, autoMax / 7));
    min = 0;
    const headroom = autoMax > Number.MAX_VALUE / 1.05 ? autoMax : autoMax * 1.05;
    max = Math.ceil(headroom / step) * step;
  } else {
    if (axis?.min === undefined) min = Math.floor(min / step) * step;
    if (axis?.max === undefined) max = Math.ceil(max / step) * step;
  }
  if (max <= min) max = min + step;
  // Guard against a hostile majorUnit that would emit millions of SVG nodes.
  if (!Number.isFinite((max - min) / step) || (max - min) / step > 200) step = autoStep;
  if (!Number.isFinite((max - min) / step) || (max - min) / step > 200)
    step = Math.max(magnitude / 200, 1e-6);
  const ticks: number[] = [];
  for (let value = min; value <= max + step * 1e-6 && ticks.length < 200; value += step) {
    ticks.push(Number(value.toFixed(6)));
  }
  if (ticks.length < 200 && ticks.at(-1)! < max - 1e-6) ticks.push(Number(max.toFixed(6)));
  return { min, max, ticks };
}

/** c:scaling/c:logBase: the value axis runs on a logarithmic scale. Equal
 *  ratios take equal space, so the major ticks are the powers of the base. A
 *  log axis needs positive bounds; a non-positive min/max falls back to the
 *  data's positive range (or a decade above 1 when there is none). */
function logAxisScale(
  values: number[],
  base: number,
  axisMin?: number,
  axisMax?: number
): ChartAxisScale {
  const positive = values.filter((value) => value > 0);
  let min =
    axisMin !== undefined && axisMin > 0 ? axisMin : positive.length ? Math.min(...positive) : 1;
  let max =
    axisMax !== undefined && axisMax > 0 ? axisMax : positive.length ? Math.max(...positive) : 10;
  if (!Number.isFinite(min) || min <= 0) min = 1;
  if (!Number.isFinite(max) || max <= 0) max = min * base;
  if (max <= min) max = min * base;
  // Ticks at each power of the base spanning [min, max], plus the exact bounds
  // so the axis ends align with the data.
  const ticks: number[] = [];
  const firstPower = Math.floor(Math.log(min) / Math.log(base));
  const lastPower = Math.ceil(Math.log(max) / Math.log(base));
  for (let power = firstPower; power <= lastPower && ticks.length < 200; power++) {
    const value = Number((base ** power).toPrecision(12));
    if (value >= min - 1e-9 && value <= max + 1e-9) ticks.push(value);
  }
  if (!ticks.length) ticks.push(min, max);
  return { min, max, ticks };
}

/** Decimal places the first numeric section of a format code asks for, or
 *  undefined when the code declares no decimal point. */
function axisDecimals(formatCode: string): number | undefined {
  const section = formatCode.split(';')[0] ?? '';
  const dot = section.indexOf('.');
  if (dot < 0) return section ? 0 : undefined;
  return (section.slice(dot + 1).match(/[0#]/g) ?? []).length;
}

/** c:numFmt@formatCode for value-axis labels. Supports the percent and grouped
 *  thousands forms; anything else falls back to the plain number. c:dispUnits
 *  divides the raw value before formatting (thousands → 12000 reads 12). */
export function formatChartAxisValue(
  value: number,
  formatCode?: string,
  displayUnit?: number
): string {
  const scaled = displayUnit && displayUnit > 0 ? value / displayUnit : value;
  const rounded = Number(scaled.toFixed(6));
  if (!formatCode || formatCode === 'General') return String(rounded);
  const decimals = axisDecimals(formatCode) ?? 0;
  if (formatCode.includes('%')) return `${(rounded * 100).toFixed(decimals)}%`;
  if (formatCode.includes(','))
    return rounded.toLocaleString('en-US', {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    });
  return decimals > 0 ? rounded.toFixed(decimals) : String(rounded);
}

export interface ChartTextStyles {
  axis?: ChartTextStyle | undefined;
  category?: ChartTextStyle | undefined;
  dataLabel?: ChartTextStyle | undefined;
  title?: ChartTextStyle | undefined;
  legend?: ChartTextStyle | undefined;
}

/** One legend line. `x` is where the entry's text starts; an entry with `index` has its series
 * or slice key drawn just before it. */
export type LegendLine = { text: string; x: number; index?: number }[];

const labelWidth = (text: string, px: number) =>
  [...text].reduce((width, char) => width + (char.charCodeAt(0) > 0x2e7f ? px : px * 0.56), 0);
export const legendLineWidth = (line: LegendLine, px: number) => {
  const last = line.at(-1);
  return last ? last.x + labelWidth(last.text, px) : 0;
};

/** Shared write/preview admission: preserve every label at readable size and
 * reserve real plotting area. Counts alone are not a layout limit. */
export function chartLayout(
  width: number,
  height: number,
  kind: ChartKind,
  title: string | undefined,
  categories: string[],
  series: OfficeChartSeries[],
  showValues = compactBarLabels(kind, series),
  showLegend = series.length > 1 || kind === 'pie' || kind === 'doughnut',
  axisScale?: ChartAxisScale,
  text: ChartTextStyles = {},
  legendPosition: ChartLegendPosition = 'bottom',
  axisFormat?: string | undefined,
  categoryAxisTitle?: string | undefined,
  valueAxisTitle?: string | undefined,
  hiddenLegendSeries: number[] = [],
  legendOverlay = false,
  axisDisplayUnit?: number | undefined,
  titleOverlay = false
) {
  const axisPt = text.axis?.fontSizePt ?? 10;
  const categoryPt = text.category?.fontSizePt ?? 10;
  const dataPt = text.dataLabel?.fontSizePt ?? 10;
  const titlePt = text.title?.fontSizePt ?? 12;
  const legendPt = text.legend?.fontSizePt ?? 10;
  const axisPx = (axisPt * 4) / 3;
  const categoryPx = (categoryPt * 4) / 3;
  const dataPx = (dataPt * 4) / 3;
  const titlePx = (titlePt * 4) / 3;
  const legendPx = (legendPt * 4) / 3;
  const titleLineHeight = titlePx * 1.15;
  const legendLineHeight = legendPx * 1.2;
  const categoryLineHeight = categoryPx * 1.2;
  const categoryBaseline = axisPx * 1.6;
  const wrap = (text: string, available: number, size: number) =>
    wrapParagraph(
      { runs: [{ text, fontSizePt: size }], align: 'left', level: 0 },
      Math.max(1, available),
      []
    ).map((line) => line.join(''));
  const titles = title ? wrap(title, width - 16, titlePt) : [];
  const circular = kind === 'pie' || kind === 'doughnut';
  if (circular && series.length > 1)
    throw new OfficeError(
      'operationUnsupported',
      `${kind} 图表当前只能绘制一个数据系列；请使用柱形、折线图或拆为多个图表。全部数据已保留，原文件未修改。`
    );
  const legendEntries = (circular ? categories : series.map((item) => item.name)).flatMap(
    (name, index) => (!circular && hiddenLegendSeries.includes(index) ? [] : [{ name, index }])
  );
  // c:legendPos l/r reserves a horizontal band beside the plot; the legend then
  // stacks one entry per line in that band instead of a bottom/top row. Circular
  // charts keep their single-line band, and an overlay floats over the plot.
  const legendSide = legendPosition === 'left' || legendPosition === 'right';
  const sideBandActive = legendSide && !legendOverlay && !circular;
  const legendKeyWidth = legendPx * 1.15;
  const sideLegendBand = sideBandActive
    ? legendEntries.reduce((max, { name }) => Math.max(max, labelWidth(name, legendPx)), 0) +
      legendKeyWidth +
      12
    : 0;
  const legends: LegendLine[] = [];
  if (showLegend && sideBandActive)
    for (const { name, index } of legendEntries)
      for (const [line, text] of wrap(
        name,
        sideLegendBand - legendKeyWidth - 12,
        legendPt
      ).entries())
        legends.push([{ text, x: legendKeyWidth, ...(line ? {} : { index }) }]);
  else if (showLegend)
    for (const { name, index } of legendEntries) {
      const lines = wrap(name, width - 16 - legendKeyWidth, legendPt);
      const last = legends.at(-1);
      const x = last ? legendLineWidth(last, legendPx) + legendPx * 1.2 + legendKeyWidth : 0;
      if (last && lines.length === 1 && x + labelWidth(name, legendPx) <= width - 16)
        last.push({ text: name, x, index });
      else
        for (const [line, text] of lines.entries())
          legends.push([{ text, x: legendKeyWidth, ...(line ? {} : { index }) }]);
    }
  // Keep end labels inside the chart even when an extreme value touches a plot edge.
  const values = showValues ? series.flatMap((item) => item.values) : [];
  const labelSpace = (positive: boolean) =>
    values.reduce(
      (space, value) =>
        value >= 0 === positive ? Math.max(space, String(value).length * dataPx * 0.56 + 6) : space,
      0
    );
  const categoryGutter = kind === 'bar' ? Math.min(width * 0.35, 140) : 28;
  const axisLabels = circular
    ? []
    : (axisScale?.ticks.map((tick) => formatChartAxisValue(tick, axisFormat, axisDisplayUnit)) ??
      []);
  const axisLabelWidth = axisLabels.reduce(
    (max, label) => Math.max(max, label.length * axisPx * 0.56),
    0
  );
  const axisGap = axisPx * 0.8;
  // An axis caption reserves a band on its side: the value-axis title sits left
  // of the tick labels (column) or below them (bar); the category-axis title
  // sits under the category labels (column) or left of them (bar).
  const axisTitleLine = axisPx * 1.4;
  const valueTitleSpace = valueAxisTitle && !circular ? axisTitleLine : 0;
  const categoryTitleSpace = categoryAxisTitle && !circular ? axisTitleLine : 0;
  const left =
    (kind === 'bar'
      ? categoryGutter + labelSpace(false) + categoryTitleSpace + valueTitleSpace
      : Math.max(categoryGutter, axisLabelWidth + axisGap) + valueTitleSpace) +
    (legendPosition === 'left' ? sideLegendBand : 0);
  const right =
    8 + (kind === 'bar' ? labelSpace(true) : 0) + (legendPosition === 'right' ? sideLegendBand : 0);
  const categoryWidth =
    kind === 'bar' ? categoryGutter - 8 : (width - left - right) / Math.max(1, categories.length);
  const labels = circular ? [] : categories.map((label) => wrap(label, categoryWidth, categoryPt));
  const labelHeight = labels.reduce(
    (max, lines) => Math.max(max, lines.length * categoryLineHeight),
    0
  );
  // An overlaid title floats over the plot, so it reserves no top band.
  const titleBand = titleOverlay ? 0 : titles.length * titleLineHeight;
  const topBase =
    (circular || kind === 'bar' ? 8 : 8 + axisPx / 2) +
    titleBand +
    (kind === 'column' && labelSpace(true) ? dataPx + 4 : 0);
  // The legend band reserves room below the plot (its default) or above it,
  // never both. Circular charts keep their single-line band as before.
  const legendLineTotal = legends.length * legendLineHeight;
  // An overlaid legend floats over the plot, so it reserves no band.
  const legendReserve =
    legendOverlay || legendSide ? 0 : circular ? legendLineTotal : legendLineTotal * 2;
  const legendOnTop = legendPosition === 'top' || legendPosition === 'topRight';
  const top = topBase + (legendOnTop ? legendReserve : 0);
  let bottom = 0;
  if (circular) bottom += 8;
  else if (kind === 'bar') bottom += 8 + (axisLabels.length ? 16 : 0);
  else bottom += categoryBaseline + Math.max(0, labelHeight - categoryLineHeight) + 4;
  if (kind === 'column' && labelSpace(false)) bottom += dataPx + 4;
  // The category-axis caption sits under the category labels on a column chart
  // and left of them on a bar chart; only the column band adds to the bottom.
  if (kind === 'column') bottom += categoryTitleSpace;
  bottom += legendOnTop ? 0 : legendReserve;
  // An overlaid legend still sits at its band position but does not shift the
  // plot: it is drawn just inside the plot's bottom edge.
  const legendTop = legendOnTop
    ? topBase + legendLineHeight
    : legendOverlay
      ? height - legendLineTotal + legendLineHeight
      : height - legendReserve + (circular ? 0 : legendLineHeight);
  // A side legend stacks its entries down the band it reserved beside the plot;
  // text is left-aligned so the entries line up in the column.
  const sideLegendX =
    legendPosition === 'left' ? left - sideLegendBand + 6 : width - sideLegendBand + 6;
  const sideLegendTop = sideBandActive ? top + legendLineHeight : legendTop;
  const plotHeight = height - top - bottom,
    plotWidth = width - left - right;
  const groupSize = (kind === 'bar' ? plotHeight : plotWidth) / Math.max(1, categories.length);
  const markSize = groupSize / Math.max(1, series.length + 0.6);
  if (
    plotWidth < 16 ||
    plotHeight < 16 ||
    (!circular && (markSize < 1 || (kind === 'bar' && labelHeight > groupSize)))
  )
    throw new OfficeError(
      'operationInvalid',
      `图表区域为 ${Math.round(width)}×${Math.round(height)}，完整标题、标签和图例排版后可用绘图区为 ${Math.round(plotWidth)}×${Math.round(plotHeight)}，不足以清晰显示当前数据；请扩大图表或拆分图表。内容未截断，原文件未修改。`
    );
  return {
    titles,
    legends,
    labels,
    left,
    right,
    top,
    bottom,
    plotWidth,
    plotHeight,
    axisPx,
    categoryPx,
    dataPx,
    titlePx,
    legendPx,
    axisGap,
    categoryBaseline,
    categoryLineHeight,
    titleLineHeight,
    legendLineHeight,
    legendTop,
    sideLegendBand,
    sideLegendActive: sideBandActive,
    sideLegendX,
    sideLegendTop,
    axisTitleLine,
    valueTitleSpace,
    categoryTitleSpace
  };
}
