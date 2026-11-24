import { parseChart } from './render-chart.js';
import { parseXml, type XmlElement } from './xml.js';
import { renderText } from './text-svg.js';
import { chartLayout } from './chart-layout.js';
import type { DisplayChart, DisplaySmartArt } from './render-chart.js';
import { type DisplayFill, type DisplayItem, type DisplayList } from './render-tree.js';

function escape(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export { cssFontFamily } from './text-svg.js';
function fillSvg(
  fill: DisplayFill | undefined,
  index: number
): { attribute: string; def?: string } {
  if (!fill || fill.kind === 'none' || fill.kind === 'image') return { attribute: 'fill="none"' };
  if (fill.kind === 'solid') return { attribute: `fill="${fill.color ?? 'none'}"` };
  if (fill.kind === 'pattern' && fill.pattern) {
    const id = `patt-${index}`;
    const { foreground, background, preset } = fill.pattern;
    const motif =
      preset.includes('dash') || preset.includes('Horz')
        ? `<rect x="0" y="3" width="8" height="2" fill="${foreground}"/>`
        : preset.includes('vert') || preset.includes('Vert')
          ? `<rect x="3" y="0" width="2" height="8" fill="${foreground}"/>`
          : `<circle cx="2" cy="2" r="1.2" fill="${foreground}"/>`;
    return {
      attribute: `fill="url(#${id})"`,
      def: `<pattern id="${id}" width="8" height="8" patternUnits="userSpaceOnUse"><rect width="8" height="8" fill="${background}"/>${motif}</pattern>`
    };
  }
  const id = `grad-${index}`;
  const angle = (((fill.angleDeg ?? 0) % 360) * Math.PI) / 180;
  const x2 = (Math.cos(angle) + 1) / 2,
    y2 = (Math.sin(angle) + 1) / 2;
  const stops = (fill.stops ?? [])
    .map((stop) => `<stop offset="${(stop.offset * 100).toFixed(1)}%" stop-color="${stop.color}"/>`)
    .join('');
  return {
    attribute: `fill="url(#${id})"`,
    def: `<linearGradient id="${id}" x1="${(1 - x2).toFixed(3)}" y1="${(1 - y2).toFixed(3)}" x2="${x2.toFixed(3)}" y2="${y2.toFixed(3)}">${stops}</linearGradient>`
  };
}

function effectFilter(item: DisplayItem, index: number): { attribute: string; def?: string } {
  if (!item.shadow && !item.glow && !item.softEdge) return { attribute: '' };
  const id = `fx-${index}`;
  const parts: string[] = [];
  if (item.glow) {
    parts.push(
      `<feFlood flood-color="${item.glow.color}" result="glowColor"/><feComposite in="glowColor" in2="SourceAlpha" operator="in"/><feGaussianBlur stdDeviation="${item.glow.blur.toFixed(2)}" result="glow"/>`
    );
  }
  if (item.shadow) {
    parts.push(
      `<feDropShadow dx="${item.shadow.dx.toFixed(2)}" dy="${item.shadow.dy.toFixed(2)}" stdDeviation="${item.shadow.blur.toFixed(2)}" flood-color="${item.shadow.color}"/>`
    );
  }
  if (item.softEdge) {
    parts.push(
      `<feGaussianBlur in="SourceGraphic" stdDeviation="${item.softEdge.toFixed(2)}" result="soft"/>`
    );
  }
  const merge = item.glow
    ? `<feMerge><feMergeNode in="glow"/><feMergeNode in="${item.softEdge ? 'soft' : 'SourceGraphic'}"/></feMerge>`
    : '';
  return {
    attribute: ` filter="url(#${id})"`,
    def: `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%">${parts.join('')}${merge}</filter>`
  };
}

function tiledImage(
  item: DisplayItem,
  href: string,
  tileId: string
): { def: string; body: string } {
  const scaleX = item.fill?.tile?.scaleX ?? 1;
  const scaleY = item.fill?.tile?.scaleY ?? 1;
  const cellW = Math.max(8, item.width * Math.min(1, scaleX));
  const cellH = Math.max(8, item.height * Math.min(1, scaleY));
  return {
    def: `<pattern id="${tileId}" x="${item.x}" y="${item.y}" width="${cellW.toFixed(2)}" height="${cellH.toFixed(2)}" patternUnits="userSpaceOnUse"><image href="${href}" x="0" y="0" width="${cellW.toFixed(2)}" height="${cellH.toFixed(2)}" preserveAspectRatio="none"/></pattern>`,
    body: `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="url(#${tileId})"/>`
  };
}

function croppedImage(
  item: DisplayItem,
  href: string,
  clipId: string
): { def?: string; body: string } {
  const crop = item.crop ?? item.fill?.crop;
  if (item.fill?.tile) return tiledImage(item, href, clipId.replace('crop', 'tile'));
  if (!crop) {
    return {
      body: `<image href="${href}" x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" preserveAspectRatio="none"/>`
    };
  }
  const srcW = Math.max(0.01, 1 - crop.l - crop.r);
  const srcH = Math.max(0.01, 1 - crop.t - crop.b);
  const imgW = item.width / srcW;
  const imgH = item.height / srcH;
  return {
    def: `<clipPath id="${clipId}"><rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}"/></clipPath>`,
    body: `<image href="${href}" x="${(item.x - crop.l * imgW).toFixed(2)}" y="${(item.y - crop.t * imgH).toFixed(2)}" width="${imgW.toFixed(2)}" height="${imgH.toFixed(2)}" preserveAspectRatio="none" clip-path="url(#${clipId})"/>`
  };
}

function renderChart(item: DisplayItem, chart: DisplayChart): string {
  const ink = chart.ink ?? '#272727';
  const geometry = chartLayout(
    item.width,
    item.height,
    chart.kind,
    chart.title,
    chart.categories,
    chart.series,
    chart.showValues === true,
    chart.showLegend
  );
  const x = item.x + geometry.left,
    y = item.y + geometry.top;
  const w = geometry.plotWidth,
    h = geometry.plotHeight;
  let min = 0,
    max = 0;
  for (const series of chart.series) {
    for (const value of series.values) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
  }
  // Normalize before subtracting to keep mixed extremes such as ±1e308 finite.
  const scale = Math.max(Math.abs(min), max) || 1;
  const range = max / scale - min / scale || 1;
  const fraction = (value: number) => (value / scale - min / scale) / range;
  const zeroX = x + w * fraction(0),
    zeroY = y + h * (1 - fraction(0));
  const valueLabel = (value: number, px: number, py: number, anchor: string) =>
    chart.showValues
      ? `<text x="${px.toFixed(2)}" y="${py.toFixed(2)}" text-anchor="${anchor}" font-size="12" fill="${ink}">${value}</text>`
      : '';
  let body = `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="${chart.background ?? 'none'}"/>`;
  geometry.titles.forEach((line, index) => {
    body += `<text x="${item.x + item.width / 2}" y="${item.y + 16 + index * 17}" text-anchor="middle" font-size="16" fill="${ink}">${escape(line)}</text>`;
  });
  geometry.legends.forEach((line, index) => {
    body += `<text x="${item.x + 8}" y="${item.y + item.height - geometry.legends.length * 14 + index * 14}" font-size="13.33" fill="${ink}">${escape(line)}</text>`;
  });
  geometry.labels.forEach((lines, index) =>
    lines.forEach((line, lineIndex) => {
      const horizontal = chart.kind === 'bar';
      const labelX = horizontal ? item.x + 4 : x + ((index + 0.5) * w) / chart.categories.length;
      const labelY = horizontal
        ? y + (index * h) / chart.categories.length + 12 + lineIndex * 13
        : y +
          h +
          13 +
          lineIndex * 13 +
          (chart.kind === 'column' && chart.showValues && min < 0 ? 14 : 0);
      body += `<text x="${labelX}" y="${labelY}" text-anchor="${horizontal ? 'start' : 'middle'}" font-size="12" fill="${ink}">${escape(line)}</text>`;
    })
  );
  if (chart.kind === 'pie' || chart.kind === 'doughnut') {
    const values = chart.series[0]?.values ?? [];
    const total = values.reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
    let angle = -Math.PI / 2;
    const cx = x + w / 2,
      cy = y + h / 2,
      r = Math.min(w, h) / 2 - 2;
    const inner = chart.kind === 'doughnut' ? r * 0.45 : 0;
    values.forEach((value, index) => {
      const sweep = (Math.max(0, value) / total) * Math.PI * 2;
      const next = angle + sweep;
      const large = sweep > Math.PI ? 1 : 0;
      const color =
        chart.pointColors?.[index] ??
        (index === 0 ? chart.series[0]?.color : undefined) ??
        ['#4F81BD', '#C0504D', '#9BBB59', '#8064A2', '#4BACC6', '#F79646'][index % 6];
      const path =
        `M${(cx + r * Math.cos(angle)).toFixed(2)},${(cy + r * Math.sin(angle)).toFixed(2)}A${r},${r} 0 ${large} 1 ${(cx + r * Math.cos(next)).toFixed(2)},${(cy + r * Math.sin(next)).toFixed(2)}` +
        (inner
          ? `L${(cx + inner * Math.cos(next)).toFixed(2)},${(cy + inner * Math.sin(next)).toFixed(2)}A${inner},${inner} 0 ${large} 0 ${(cx + inner * Math.cos(angle)).toFixed(2)},${(cy + inner * Math.sin(angle)).toFixed(2)}Z`
          : `L${cx},${cy}Z`);
      body += `<path d="${path}" fill="${color}"/>`;
      angle = next;
    });
    return body;
  }
  if (min < 0) {
    body +=
      chart.kind === 'bar'
        ? `<path d="M${zeroX},${y}v${h}" fill="none" stroke="#94A3B8"/>`
        : `<path d="M${x},${zeroY}h${w}" fill="none" stroke="#94A3B8"/>`;
  }
  const groups = chart.categories.length || 1;
  const seriesCount = Math.max(1, chart.series.length);
  if (chart.kind === 'bar') {
    const slot = h / groups,
      barH = slot / (seriesCount + 0.6);
    chart.categories.forEach((_label, index) => {
      chart.series.forEach((series, seriesIndex) => {
        const value = series.values[index] ?? 0;
        const end = x + fraction(value) * w;
        const width = Math.abs(end - zeroX);
        const top = y + index * slot + barH * seriesIndex;
        body += `<rect x="${Math.min(end, zeroX).toFixed(2)}" y="${top.toFixed(2)}" width="${width.toFixed(2)}" height="${barH.toFixed(2)}" fill="${(seriesIndex === 0 && chart.pointColors?.[index]) || series.color}"/>`;
        body += valueLabel(
          value,
          end + (value < 0 ? -3 : 3),
          top + barH / 2 + 4,
          value < 0 ? 'end' : 'start'
        );
      });
    });
    return body;
  }
  const slot = w / groups;
  if (chart.kind === 'line' || chart.kind === 'area') {
    chart.series.forEach((series) => {
      const points = series.values.map((value, index) => {
        const px = x + slot * (index + 0.5);
        const py = y + h - fraction(value) * h;
        return `${px.toFixed(2)},${py.toFixed(2)}`;
      });
      if (chart.kind === 'area') {
        body += `<polygon points="${(x + slot / 2).toFixed(2)},${zeroY.toFixed(2)} ${points.join(' ')} ${(x + w - slot / 2).toFixed(2)},${zeroY.toFixed(2)}" fill="${series.color}" opacity="0.35"/>`;
      }
      body += `<polyline points="${points.join(' ')}" fill="none" stroke="${series.color}" stroke-width="2"/>`;
    });
    return body;
  }
  const barW = slot / (seriesCount + 0.6);
  chart.categories.forEach((_label, index) => {
    chart.series.forEach((series, seriesIndex) => {
      const value = series.values[index] ?? 0;
      const end = y + h * (1 - fraction(value));
      const height = Math.abs(end - zeroY);
      const left = x + index * slot + barW * seriesIndex;
      body += `<rect x="${left.toFixed(2)}" y="${Math.min(end, zeroY).toFixed(2)}" width="${barW.toFixed(2)}" height="${height.toFixed(2)}" fill="${(seriesIndex === 0 && chart.pointColors?.[index]) || series.color}"/>`;
      body += valueLabel(value, left + barW / 2, end + (value < 0 ? 12 : -3), 'middle');
    });
  });
  return body;
}

function renderSmartArt(item: DisplayItem, art: DisplaySmartArt): string {
  const gap = 8;
  const count = Math.max(1, art.nodes.length);
  const width = Math.max(24, (item.width - gap * (count + 1)) / count);
  const height = Math.max(24, item.height - gap * 2);
  let body = `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="#F8FAFC" stroke="#D5DCE6"/>`;
  art.nodes.forEach((node, index) => {
    const x = item.x + gap + index * (width + gap);
    const y = item.y + gap;
    body += `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${width.toFixed(2)}" height="${height.toFixed(2)}" rx="8" fill="${node.fill}"/>`;
    body += `<text x="${(x + width / 2).toFixed(2)}" y="${(y + height / 2).toFixed(2)}" text-anchor="middle" font-size="12" fill="#FFFFFF">${escape(node.text)}</text>`;
  });
  return body;
}

function placeholder(item: DisplayItem, label: string): string {
  return `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" fill="#F4F6FA" stroke="#94A3B8" stroke-dasharray="6 4" rx="6"/><text x="${(item.x + item.width / 2).toFixed(2)}" y="${(item.y + item.height / 2).toFixed(2)}" text-anchor="middle" font-size="14" fill="#64748B">${escape(label)}</text>`;
}

export function renderSvg(list: DisplayList): string {
  const defs: string[] = [];
  let paintIndex = 0;
  const items = list.items
    .map((item) => {
      const transform = [
        item.rotationDeg
          ? `rotate(${item.rotationDeg.toFixed(2)} ${(item.x + item.width / 2).toFixed(2)} ${(item.y + item.height / 2).toFixed(2)})`
          : '',
        item.flipH ? `translate(${(2 * item.x + item.width).toFixed(2)},0) scale(-1,1)` : '',
        item.flipV ? `translate(0,${(2 * item.y + item.height).toFixed(2)}) scale(1,-1)` : ''
      ]
        .filter(Boolean)
        .join(' ');
      const idAttribute =
        item.elementId && !item.decoration ? ` data-element="${escape(item.elementId)}"` : '';
      const open = `<g${idAttribute}${transform ? ` transform="${transform}"` : ''}>`;
      if (item.vectorSvg) {
        return `${open}<svg x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" viewBox="${item.vectorSvg.viewBox}" overflow="visible">${item.vectorSvg.body}</svg></g>`;
      }
      if (item.kind === 'picture' && !item.imageUrl) {
        return `${open}${placeholder(item, `图片 · ${item.name || 'image'}`)}</g>`;
      }
      if (item.chartView) {
        return `${open}${renderChart(item, item.chartView)}</g>`;
      }
      if (item.smartArtView) {
        return `${open}${renderSmartArt(item, item.smartArtView)}</g>`;
      }
      if (item.imageUrl || item.fill?.kind === 'image') {
        const href = item.imageUrl ?? item.fill?.imageUrl ?? '';
        if (!href) return `${open}${placeholder(item, `图片 · ${item.name || 'image'}`)}</g>`;
        const painted = croppedImage(item, href, `crop-${paintIndex}`);
        paintIndex += 1;
        if (painted.def) defs.push(painted.def);
        return `${open}${painted.body}</g>`;
      }
      if (item.chart && !item.chartView)
        return `${open}${placeholder(item, `图表 · ${item.name || 'chart'}`)}</g>`;
      if (item.smartArt && !item.smartArtView)
        return `${open}${placeholder(item, `SmartArt · ${item.name || 'diagram'}`)}</g>`;
      if (item.kind === 'graphicFrame' && !item.table)
        return `${open}${placeholder(item, item.name || 'graphic')}</g>`;
      if (item.table) {
        let body = '';
        for (const row of item.table.rows) {
          for (const cell of row.cells) {
            body += `<rect x="${cell.x.toFixed(2)}" y="${cell.y.toFixed(2)}" width="${cell.width.toFixed(2)}" height="${cell.height.toFixed(2)}" fill="${cell.fill ?? '#FFFFFF'}" stroke="${cell.stroke ?? '#D5DCE6'}"/>`;
            body += renderText(
              cell.paragraphs,
              cell.x + 4,
              cell.y + 2,
              Math.max(4, cell.width - 8),
              Math.max(4, cell.height - 4),
              't',
              1,
              list.fonts
            );
          }
        }
        return `${open}${body}</g>`;
      }
      const paint = fillSvg(item.fill, paintIndex);
      if (paint.def) defs.push(paint.def);
      const effect = effectFilter(item, paintIndex);
      if (effect.def) defs.push(effect.def);
      paintIndex += 1;
      let arrow = '';
      if (item.triangleEnd && item.line) {
        const id = 'arrow-' + paintIndex;
        defs.push(
          `<marker id="${id}" viewBox="0 0 6 6" refX="6" refY="3" markerWidth="4" markerHeight="4" orient="auto"><path d="M0 0L6 3L0 6Z" fill="${item.line.color}"/></marker>`
        );
        arrow = ` marker-end="url(#${id})"`;
      }
      const stroke = item.line
        ? ` stroke="${item.line.color}" stroke-width="${item.line.width}"`
        : '';
      let body = item.shapePath
        ? `<path d="${item.shapePath}" transform="translate(${item.x},${item.y})" ${paint.attribute}${stroke}${arrow}${effect.attribute}/>`
        : `<rect x="${item.x}" y="${item.y}" width="${item.width}" height="${item.height}" ${paint.attribute}${stroke}${effect.attribute}/>`;
      if (item.paragraphs?.length && item.body) {
        body += renderText(
          item.paragraphs,
          item.x + item.body.insetL,
          item.y + item.body.insetT,
          Math.max(4, item.width - item.body.insetL - item.body.insetR),
          Math.max(4, item.height - item.body.insetT - item.body.insetB),
          item.body.anchor,
          item.body.autofitScale,
          list.fonts
        );
      }
      return `${open}${body}</g>`;
    })
    .join('');
  const backdropFill = list.backgroundFill;
  let backdrop = `<rect width="100%" height="100%" fill="${list.backgroundColor ?? '#FFFFFF'}"/>`;
  if (backdropFill?.kind === 'image' && (backdropFill.imageUrl || list.backgroundImage)) {
    const href = backdropFill.imageUrl ?? list.backgroundImage ?? '';
    const painted = croppedImage(
      {
        x: 0,
        y: 0,
        width: list.width,
        height: list.height,
        fill: backdropFill,
        crop: backdropFill.crop
      } as DisplayItem,
      href,
      `crop-bg`
    );
    if (painted.def) defs.unshift(painted.def);
    backdrop = painted.body;
  } else if (backdropFill && backdropFill.kind !== 'none' && backdropFill.kind !== 'image') {
    const paint = fillSvg(backdropFill, 9000);
    if (paint.def) defs.unshift(paint.def);
    backdrop = `<rect width="100%" height="100%" ${paint.attribute}/>`;
  } else if (list.backgroundImage) {
    backdrop = `<image href="${list.backgroundImage}" x="0" y="0" width="${list.width}" height="${list.height}" preserveAspectRatio="none"/>`;
  }
  const defsBlock = defs.length ? `<defs>${defs.join('')}</defs>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${list.width}" height="${list.height}" viewBox="0 0 ${list.width} ${list.height}" data-office-fonts="${escape(JSON.stringify((list.fonts ?? []).map((font) => font.advances ?? {})))}" data-profile="${list.profile}">${backdrop}${defsBlock}${items}</svg>`;
}

export function emitSvg(list: DisplayList): string {
  return renderSvg(list);
}

/** Render a stored OOXML chart with the same renderer used by Office slides. */
export function renderStoredChart(
  xml: Uint8Array | XmlElement,
  width = 560,
  height = 300,
  readRange?: (formula: string) => string[] | undefined
): string {
  const chart = parseChart(xml instanceof Uint8Array ? parseXml(xml) : xml, undefined, readRange);
  if (!chart) return '';
  const item: DisplayItem = {
    elementId: 'chart',
    kind: 'graphicFrame',
    name: '',
    x: 0,
    y: 0,
    width,
    height
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="white"/>${renderChart(item, chart)}</svg>`;
}
