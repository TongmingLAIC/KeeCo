export interface EmbeddedFontMetrics {
  advance(char: string, sizePx: number): number | undefined;
  /** Normalized advances travel with an SVG so browser drafts use the same metrics. */
  advances?: Record<string, number>;
}

function view(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

function tagAt(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    data[offset] ?? 0,
    data[offset + 1] ?? 0,
    data[offset + 2] ?? 0,
    data[offset + 3] ?? 0
  );
}

function table(data: Uint8Array, name: string): Uint8Array | undefined {
  if (data.length < 12) return undefined;
  const dv = view(data);
  const count = dv.getUint16(4, false);
  for (let index = 0; index < count; index += 1) {
    const base = 12 + index * 16;
    if (base + 16 > data.length) break;
    if (tagAt(data, base) !== name) continue;
    const offset = dv.getUint32(base + 8, false);
    const length = dv.getUint32(base + 12, false);
    if (offset + length > data.length) return undefined;
    return data.subarray(offset, offset + length);
  }
  return undefined;
}

function cmapFormat4(cmap: Uint8Array): Map<number, number> | undefined {
  const dv = view(cmap);
  const numTables = dv.getUint16(2, false);
  for (let index = 0; index < numTables; index += 1) {
    const offset = dv.getUint32(4 + index * 8 + 4, false);
    if (offset + 16 > cmap.length || dv.getUint16(offset, false) !== 4) continue;
    const segCount = dv.getUint16(offset + 6, false) / 2;
    const endAt = offset + 14;
    const startAt = endAt + segCount * 2 + 2;
    const deltaAt = startAt + segCount * 2;
    const rangeAt = deltaAt + segCount * 2;
    const map = new Map<number, number>();
    for (let seg = 0; seg < segCount; seg += 1) {
      const end = dv.getUint16(endAt + seg * 2, false);
      const start = dv.getUint16(startAt + seg * 2, false);
      const delta = dv.getInt16(deltaAt + seg * 2, false);
      const range = dv.getUint16(rangeAt + seg * 2, false);
      for (let code = start; code <= end; code += 1) {
        let glyph = 0;
        if (range === 0) glyph = (code + delta) & 0xffff;
        else {
          const address = rangeAt + seg * 2 + range + (code - start) * 2;
          if (address + 2 <= cmap.length) {
            const fromRange = dv.getUint16(address, false);
            glyph = fromRange ? (fromRange + delta) & 0xffff : 0;
          }
        }
        if (glyph) map.set(code, glyph);
      }
    }
    return map;
  }
  return undefined;
}

export function parseEmbeddedFont(data: Uint8Array): EmbeddedFontMetrics | undefined {
  if (
    data.length < 12 ||
    (tagAt(data, 0) !== '\0\x01\0\0' && tagAt(data, 0) !== 'OTTO' && tagAt(data, 0) !== 'true')
  ) {
    return undefined;
  }
  const head = table(data, 'head');
  const hhea = table(data, 'hhea');
  const hmtx = table(data, 'hmtx');
  const cmap = table(data, 'cmap');
  if (!head || !hhea || !hmtx || !cmap || head.length < 20 || hhea.length < 36) return undefined;
  const units = view(head).getUint16(18, false) || 1000;
  const numberOfHMetrics = view(hhea).getUint16(34, false);
  const glyphs = cmapFormat4(cmap);
  if (!glyphs || !numberOfHMetrics) return undefined;
  const advances = new Map<number, number>();
  const hv = view(hmtx);
  for (let glyph = 0; glyph < numberOfHMetrics; glyph += 1) {
    const offset = glyph * 4;
    if (offset + 2 > hmtx.length) break;
    advances.set(glyph, hv.getUint16(offset, false));
  }
  const last = advances.get(numberOfHMetrics - 1) ?? units;
  const normalized = Object.fromEntries(
    [...glyphs].map(([code, glyph]) => [String(code), (advances.get(glyph) ?? last) / units])
  );
  return {
    advances: normalized,
    advance(char: string, sizePx: number): number | undefined {
      const code = char.codePointAt(0);
      if (code === undefined) return undefined;
      const glyph = glyphs.get(code);
      if (glyph === undefined) return undefined;
      const width = advances.get(glyph) ?? last;
      return (width / units) * sizePx;
    }
  };
}

export function restoreFontMetrics(tables: Record<string, number>[]): EmbeddedFontMetrics[] {
  return tables.map((advances) => ({
    advances,
    advance(char, sizePx) {
      const width = advances[String(char.codePointAt(0))];
      return width === undefined ? undefined : width * sizePx;
    }
  }));
}

export function fontsFromParts(parts: Map<string, Uint8Array>): EmbeddedFontMetrics[] {
  const fonts: EmbeddedFontMetrics[] = [];
  for (const [name, bytes] of parts) {
    if (!/\.(ttf|otf)$/i.test(name) && !name.startsWith('ppt/fonts/')) continue;
    const parsed = parseEmbeddedFont(bytes);
    if (parsed) fonts.push(parsed);
  }
  return fonts;
}

export function advanceWithFonts(
  text: string,
  sizePx: number,
  fonts: EmbeddedFontMetrics[],
  fallback: (text: string, size: number) => number
): number {
  if (!fonts.length) return fallback(text, sizePx);
  let total = 0;
  for (const char of text) {
    const next = fonts
      .map((font) => font.advance(char, sizePx))
      .find((value) => value !== undefined);
    total += next ?? fallback(char, sizePx);
  }
  return total;
}
