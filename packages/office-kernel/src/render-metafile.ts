export interface MetafileSvg {
  viewBox: string;
  body: string;
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function u16(data: DataView, offset: number, le = true): number {
  return data.getUint16(offset, le);
}

function i16(data: DataView, offset: number, le = true): number {
  return data.getInt16(offset, le);
}

function u32(data: DataView, offset: number, le = true): number {
  return data.getUint32(offset, le);
}

function i32(data: DataView, offset: number, le = true): number {
  return data.getInt32(offset, le);
}

function mapBox(
  left: number,
  top: number,
  right: number,
  bottom: number
): { sx: number; sy: number; ox: number; oy: number; w: number; h: number } {
  const w = Math.max(1, Math.abs(right - left));
  const h = Math.max(1, Math.abs(bottom - top));
  return { sx: 1, sy: 1, ox: Math.min(left, right), oy: Math.min(top, bottom), w, h };
}

function rgb(color: number): string {
  const value = color >>> 0;
  const r = value & 255,
    g = (value >> 8) & 255,
    b = (value >> 16) & 255;
  return `#${[r, g, b].map((item) => item.toString(16).padStart(2, '0')).join('')}`;
}

export function renderMetafile(data: Uint8Array): MetafileSvg | undefined {
  if (
    data.length >= 4 &&
    data[0] === 0xd7 &&
    data[1] === 0xcd &&
    data[2] === 0xc6 &&
    data[3] === 0x9a
  ) {
    return renderWmf(data, 22);
  }
  if (data.length >= 4 && data[0] === 1 && data[1] === 0 && (data[2] === 9 || data[2] === 0)) {
    return renderWmf(data, 0);
  }
  if (data.length >= 44 && data[0] === 1 && data[1] === 0 && data[2] === 0 && data[3] === 0) {
    return renderEmf(data);
  }
  return undefined;
}

function renderWmf(data: Uint8Array, headerAt: number): MetafileSvg | undefined {
  if (data.length < headerAt + 18) return undefined;
  const dv = view(data);
  let box = { sx: 1, sy: 1, ox: 0, oy: 0, w: 96, h: 96 };
  if (headerAt === 22) {
    box = mapBox(i16(dv, 6), i16(dv, 8), i16(dv, 10), i16(dv, 12));
  }
  let cursor = headerAt + 18;
  const objects: Array<{ kind: 'pen' | 'brush'; color: string; width: number } | undefined> = [];
  let pen = { color: '#000000', width: 1 };
  let brush = { color: '#000000', width: 0 };
  let x = 0,
    y = 0;
  const body: string[] = [];
  const pt = (px: number, py: number) =>
    `${((px - box.ox) * box.sx).toFixed(2)},${((py - box.oy) * box.sy).toFixed(2)}`;
  while (cursor + 6 <= data.length) {
    const size = u32(dv, cursor);
    const func = u16(dv, cursor + 4);
    if (size < 3 || cursor + size * 2 > data.length) break;
    const arg = cursor + 6;
    if (func === 0x0214) {
      y = i16(dv, arg);
      x = i16(dv, arg + 2);
    } else if (func === 0x0213) {
      const nx = i16(dv, arg + 2),
        ny = i16(dv, arg);
      body.push(
        `<line x1="${pt(x, y).split(',')[0]}" y1="${pt(x, y).split(',')[1]}" x2="${pt(nx, ny).split(',')[0]}" y2="${pt(nx, ny).split(',')[1]}" stroke="${pen.color}" stroke-width="${Math.max(1, pen.width)}"/>`
      );
      x = nx;
      y = ny;
    } else if (func === 0x041b || func === 0x0418) {
      const y2 = i16(dv, arg),
        x2 = i16(dv, arg + 2),
        y1 = i16(dv, arg + 4),
        x1 = i16(dv, arg + 6);
      const [a, b] = pt(x1, y1).split(',').map(Number) as [number, number];
      const [c, d] = pt(x2, y2).split(',').map(Number) as [number, number];
      const tag = func === 0x0418 ? 'ellipse' : 'rect';
      const rx = Math.abs(c - a) / 2,
        ry = Math.abs(d - b) / 2;
      body.push(
        tag === 'ellipse'
          ? `<ellipse cx="${(a + c) / 2}" cy="${(b + d) / 2}" rx="${rx}" ry="${ry}" fill="${brush.color}" stroke="${pen.color}"/>`
          : `<rect x="${Math.min(a, c)}" y="${Math.min(b, d)}" width="${Math.abs(c - a)}" height="${Math.abs(d - b)}" fill="${brush.color}" stroke="${pen.color}"/>`
      );
    } else if (func === 0x0324 || func === 0x0325) {
      const count = u16(dv, arg);
      const points: string[] = [];
      for (let index = 0; index < count; index += 1) {
        const px = i16(dv, arg + 2 + index * 4);
        const py = i16(dv, arg + 4 + index * 4);
        points.push(pt(px, py));
      }
      if (points.length) {
        body.push(
          func === 0x0324
            ? `<polygon points="${points.join(' ')}" fill="${brush.color}" stroke="${pen.color}"/>`
            : `<polyline points="${points.join(' ')}" fill="none" stroke="${pen.color}"/>`
        );
      }
    } else if (func === 0x02fa) {
      objects.push({
        kind: 'pen',
        color: rgb(u32(dv, arg + 4)),
        width: Math.max(1, u16(dv, arg + 2))
      });
    } else if (func === 0x02fc) {
      objects.push({ kind: 'brush', color: rgb(u32(dv, arg + 4)), width: 0 });
    } else if (func === 0x012d) {
      const selected = objects[u16(dv, arg)];
      if (selected?.kind === 'pen') pen = selected;
      if (selected?.kind === 'brush') brush = selected;
    }
    cursor += size * 2;
  }
  if (!body.length) return undefined;
  return { viewBox: `0 0 ${box.w} ${box.h}`, body: body.join('') };
}

function renderEmf(data: Uint8Array): MetafileSvg | undefined {
  if (data.length < 88) return undefined;
  const dv = view(data);
  const box = mapBox(i32(dv, 8), i32(dv, 12), i32(dv, 16), i32(dv, 20));
  let cursor = 0;
  const body: string[] = [];
  const pt = (px: number, py: number) => `${(px - box.ox).toFixed(2)},${(py - box.oy).toFixed(2)}`;
  while (cursor + 8 <= data.length) {
    const type = u32(dv, cursor);
    const size = u32(dv, cursor + 4);
    if (size < 8 || cursor + size > data.length) break;
    if (type === 14) break;
    if (type === 3 || type === 4) {
      const count = i32(dv, cursor + 8);
      const points: string[] = [];
      for (let index = 0; index < count; index += 1) {
        points.push(pt(i32(dv, cursor + 12 + index * 8), i32(dv, cursor + 16 + index * 8)));
      }
      if (points.length) {
        body.push(
          type === 3
            ? `<polygon points="${points.join(' ')}" fill="#4F81BD" stroke="#1F497D"/>`
            : `<polyline points="${points.join(' ')}" fill="none" stroke="#1F497D"/>`
        );
      }
    } else if (type === 43 || type === 42) {
      const l = i32(dv, cursor + 8),
        t = i32(dv, cursor + 12),
        r = i32(dv, cursor + 16),
        b = i32(dv, cursor + 20);
      const [x1, y1] = pt(l, t).split(',').map(Number) as [number, number];
      const [x2, y2] = pt(r, b).split(',').map(Number) as [number, number];
      body.push(
        type === 42
          ? `<ellipse cx="${(x1 + x2) / 2}" cy="${(y1 + y2) / 2}" rx="${Math.abs(x2 - x1) / 2}" ry="${Math.abs(y2 - y1) / 2}" fill="#4F81BD" stroke="#1F497D"/>`
          : `<rect x="${Math.min(x1, x2)}" y="${Math.min(y1, y2)}" width="${Math.abs(x2 - x1)}" height="${Math.abs(y2 - y1)}" fill="#4F81BD" stroke="#1F497D"/>`
      );
    }
    cursor += size;
  }
  if (!body.length) return undefined;
  return { viewBox: `0 0 ${box.w} ${box.h}`, body: body.join('') };
}
