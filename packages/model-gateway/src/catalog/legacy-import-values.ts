import { conversionError } from './legacy-import-schema.js';

/** JSON number kept as the original literal so PG numeric/jsonb is not IEEE-rounded. */
export class JsonDecimal {
  readonly literal: string;
  constructor(literal: string) {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(literal)) {
      throw conversionError('json', `无效的数字字面量 ${literal}`);
    }
    this.literal = literal;
  }
}

export function parseJsonLossless(text: string, field: string): unknown {
  const parser = new JsonText(text, field);
  const value = parser.parseValue();
  parser.skipWs();
  if (!parser.eof()) throw conversionError(field, 'JSON 文本包含尾随数据');
  return value;
}

export function stringifyJsonLossless(value: unknown, field: string): string {
  return writeJson(value, field);
}

function writeJson(value: unknown, field: string): string {
  if (value === null) return 'null';
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (value instanceof JsonDecimal) return value.literal;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw conversionError(field, 'JavaScript number is not a lossless JSON numeric');
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => writeJson(item, `${field}[${index}]`)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b)
    );
    return `{${entries
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${JSON.stringify(key)}:${writeJson(item, `${field}.${key}`)}`)
      .join(',')}}`;
  }
  throw conversionError(field, '不支持的 JSON 值');
}

class JsonText {
  private i = 0;
  constructor(
    private readonly text: string,
    private readonly field: string
  ) {}
  eof(): boolean {
    return this.i >= this.text.length;
  }
  skipWs(): void {
    while (this.i < this.text.length && /[ \t\n\r]/.test(this.text[this.i]!)) this.i += 1;
  }
  parseValue(): unknown {
    this.skipWs();
    const ch = this.text[this.i];
    if (ch === '"') return this.parseString();
    if (ch === '{') return this.parseObject();
    if (ch === '[') return this.parseArray();
    if (ch === 't') return this.consume('true', true);
    if (ch === 'f') return this.consume('false', false);
    if (ch === 'n') return this.consume('null', null);
    if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) return this.parseNumber();
    throw conversionError(this.field, 'invalid JSON value');
  }
  private consume(token: string, value: unknown): unknown {
    if (this.text.slice(this.i, this.i + token.length) !== token) {
      throw conversionError(this.field, `expected ${token}`);
    }
    this.i += token.length;
    return value;
  }
  private parseNumber(): JsonDecimal {
    const start = this.i;
    if (this.text[this.i] === '-') this.i += 1;
    if (this.text[this.i] === '0') this.i += 1;
    else {
      if (!/[1-9]/.test(this.text[this.i] ?? ''))
        throw conversionError(this.field, 'invalid number');
      while (/[0-9]/.test(this.text[this.i] ?? '')) this.i += 1;
    }
    if (this.text[this.i] === '.') {
      this.i += 1;
      if (!/[0-9]/.test(this.text[this.i] ?? ''))
        throw conversionError(this.field, 'invalid number');
      while (/[0-9]/.test(this.text[this.i] ?? '')) this.i += 1;
    }
    if (this.text[this.i] === 'e' || this.text[this.i] === 'E') {
      this.i += 1;
      if (this.text[this.i] === '+' || this.text[this.i] === '-') this.i += 1;
      if (!/[0-9]/.test(this.text[this.i] ?? ''))
        throw conversionError(this.field, 'invalid number');
      while (/[0-9]/.test(this.text[this.i] ?? '')) this.i += 1;
    }
    return new JsonDecimal(this.text.slice(start, this.i));
  }
  private parseString(): string {
    this.i += 1;
    let out = '';
    while (this.i < this.text.length) {
      const ch = this.text[this.i]!;
      if (ch === '"') {
        this.i += 1;
        return out;
      }
      if (ch === '\\') {
        this.i += 1;
        const esc = this.text[this.i];
        this.i += 1;
        if (esc === 'u') {
          const hex = this.text.slice(this.i, this.i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex))
            throw conversionError(this.field, 'invalid unicode escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          this.i += 4;
        } else {
          const mapped: Record<string, string> = {
            '"': '"',
            '\\': '\\',
            '/': '/',
            b: '\b',
            f: '\f',
            n: '\n',
            r: '\r',
            t: '\t'
          };
          if (esc === undefined || mapped[esc] === undefined) {
            throw conversionError(this.field, 'invalid string escape');
          }
          out += mapped[esc];
        }
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) throw conversionError(this.field, 'unescaped control in string');
      out += ch;
      this.i += 1;
    }
    throw conversionError(this.field, 'unterminated string');
  }
  private parseArray(): unknown[] {
    this.i += 1;
    this.skipWs();
    const items: unknown[] = [];
    if (this.text[this.i] === ']') {
      this.i += 1;
      return items;
    }
    for (;;) {
      items.push(this.parseValue());
      this.skipWs();
      if (this.text[this.i] === ']') {
        this.i += 1;
        return items;
      }
      if (this.text[this.i] !== ',') throw conversionError(this.field, 'expected comma in array');
      this.i += 1;
    }
  }
  private parseObject(): Record<string, unknown> {
    this.i += 1;
    this.skipWs();
    const out: Record<string, unknown> = {};
    if (this.text[this.i] === '}') {
      this.i += 1;
      return out;
    }
    for (;;) {
      this.skipWs();
      if (this.text[this.i] !== '"') throw conversionError(this.field, 'expected object key');
      const key = this.parseString();
      this.skipWs();
      if (this.text[this.i] !== ':') throw conversionError(this.field, 'expected colon');
      this.i += 1;
      out[key] = this.parseValue();
      this.skipWs();
      if (this.text[this.i] === '}') {
        this.i += 1;
        return out;
      }
      if (this.text[this.i] !== ',') throw conversionError(this.field, 'expected comma in object');
      this.i += 1;
    }
  }
}

export function adoptJson(value: unknown, field: string): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (value instanceof JsonDecimal) return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw conversionError(
        field,
        'JavaScript number cannot round-trip nested JSON numeric precision'
      );
    }
    return new JsonDecimal(String(value));
  }
  if (typeof value === 'bigint') return new JsonDecimal(value.toString());
  if (Array.isArray(value))
    return value.map((item, index) => adoptJson(item, `${field}[${index}]`));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      out[key] = adoptJson(item, `${field}.${key}`);
    }
    return out;
  }
  throw conversionError(field, '不支持的 JSON 值');
}

export function asJsonValue(value: unknown, field: string): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return parseJsonLossless(value, field);
  return adoptJson(value, field);
}

export function asJsonObject(value: unknown, field: string): Record<string, unknown> | null {
  const parsed = asJsonValue(value, field);
  if (parsed === null) return null;
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    parsed instanceof JsonDecimal
  ) {
    throw conversionError(field, 'expected JSON object');
  }
  return parsed as Record<string, unknown>;
}

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * Required timestamptz as explicit UTC text with 6-digit fractional seconds.
 * Does not use JS Date parsing, which truncates PostgreSQL microseconds.
 */
export function asRequiredTimestamptz(value: unknown, field: string): string {
  if (value instanceof Date) {
    throw conversionError(
      field,
      'JavaScript Date cannot preserve PostgreSQL timestamptz microseconds'
    );
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw conversionError(field, 'required timestamptz is missing or not text');
  }
  const match = TIMESTAMP.exec(value);
  if (!match) throw conversionError(field, 'timestamptz is not a complete UTC/offset timestamp');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = (match[7] ?? '.').slice(1).padEnd(6, '0');
  const offsetToken = match[8]!;
  let offsetMinutes = 0;
  if (offsetToken !== 'Z') {
    const sign = offsetToken.startsWith('-') ? -1 : 1;
    const digits = offsetToken.replace(/[+-]/, '').replace(':', '');
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
  }
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day ||
    utc.getUTCHours() !== hour ||
    utc.getUTCMinutes() !== minute ||
    utc.getUTCSeconds() !== second
  ) {
    throw conversionError(field, 'timestamptz civil components are invalid');
  }
  utc.setUTCMinutes(utc.getUTCMinutes() - offsetMinutes);
  const yyyy = String(utc.getUTCFullYear()).padStart(4, '0');
  const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(utc.getUTCDate()).padStart(2, '0');
  const hh = String(utc.getUTCHours()).padStart(2, '0');
  const mi = String(utc.getUTCMinutes()).padStart(2, '0');
  const ss = String(utc.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}.${fraction}Z`;
}

export function asRequiredText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw conversionError(field, 'required text is missing or empty');
  }
  return value;
}

export function asNullableText(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw conversionError(field, 'expected text or null');
  return value;
}

export function asRequiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean')
    throw conversionError(field, 'required boolean is missing or not boolean');
  return value;
}

export function asTextArray(value: unknown, field: string): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw conversionError(field, 'expected text array or null');
  return value.map((item, index) => {
    if (typeof item !== 'string')
      throw conversionError(`${field}[${index}]`, 'expected text array element');
    return item;
  });
}

export function asNullableInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw conversionError(field, 'integer is not a safe integer');
    return value;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed))
      throw conversionError(field, 'integer is not a safe integer');
    return parsed;
  }
  throw conversionError(field, 'expected integer or null');
}

export function asRequiredInt(value: unknown, field: string): number {
  const parsed = asNullableInt(value, field);
  if (parsed === null) throw conversionError(field, 'required integer is missing');
  return parsed;
}

export function asNullableNumericText(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof JsonDecimal) return value.literal;
  if (typeof value === 'string') {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
      throw conversionError(field, 'numeric text is not a decimal literal');
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw conversionError(field, 'JavaScript number cannot preserve numeric precision');
    }
    return String(value);
  }
  throw conversionError(field, 'expected numeric text or null');
}
