import type { DocumentCommand } from './protocol.js';

const INTEGER_FIELDS = new Set([
  'expectedMatches',
  'xEmu',
  'yEmu',
  'cxEmu',
  'cyEmu',
  'row',
  'column',
  'rows',
  'columns',
  'widthEmu',
  'heightEmu',
  'indentLevel',
  'baseline',
  'durationMs'
]);
const NUMBER_FIELDS = new Set([
  'characterSpacingPt',
  'fontSizePt',
  'lineSpacingPercent',
  'spaceBeforePt',
  'spaceAfterPt',
  'brightness',
  'contrast',
  'transparency'
]);
const BOOLEAN_FIELDS = new Set([
  'bold',
  'italic',
  'underline',
  'strike',
  'firstRow',
  'lastRow',
  'firstColumn',
  'lastColumn',
  'bandColumn',
  'bandRow',
  'grayscale'
]);
const STRING_ARRAY_FIELDS = new Set(['bullets', 'categories', 'elementIds']);
const JSON_FIELDS = new Set(['paragraphs', 'colors', 'series', 'range']);

/**
 * Convert unambiguous string forms onto the command field's declared type.
 * A string that is not that type is left unchanged so validation can name it.
 */
export function coerceCommands(commands: readonly DocumentCommand[]): DocumentCommand[] {
  return commands.map((command) => coerceCommand(command));
}

function coerceCommand(command: DocumentCommand): DocumentCommand {
  if (!command || typeof command !== 'object') return command;
  const source = command as unknown as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...source };
  for (const [key, value] of Object.entries(source)) {
    const coerced = coerceField(key, value);
    if (coerced !== value) {
      next[key] = coerced;
      changed = true;
    }
  }
  return (changed ? next : command) as DocumentCommand;
}

function coerceField(key: string, value: unknown): unknown {
  if (typeof value === 'string' && INTEGER_FIELDS.has(key)) {
    const number = coerceInteger(value);
    if (number !== undefined) return number;
  }
  if (typeof value === 'string' && NUMBER_FIELDS.has(key)) {
    const number = coerceDecimal(value);
    if (number !== undefined) return number;
  }
  if (typeof value === 'string' && BOOLEAN_FIELDS.has(key)) {
    const lower = value.trim().toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  if (STRING_ARRAY_FIELDS.has(key)) return coerceStringArray(value);
  if (typeof value === 'string' && JSON_FIELDS.has(key)) {
    const parsed = parseJson(value);
    if (parsed !== undefined) return parsed;
  }
  return value;
}

function coerceStringArray(value: unknown): unknown {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return value === undefined || value === null ? value : [value];
  const text = value.trim();
  if (text.startsWith('[')) {
    const parsed = parseJson(text);
    return Array.isArray(parsed) ? parsed : value;
  }
  return [value];
}

function coerceInteger(value: string): number | undefined {
  const text = value.trim();
  if (!/^-?(?:0|[1-9]\d*)$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
}

function coerceDecimal(value: string): number | undefined {
  const text = value.trim();
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return undefined;
  const number = Number(text);
  return Number.isFinite(number) ? number : undefined;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}
