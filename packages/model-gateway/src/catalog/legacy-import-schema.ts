/**
 * PostgreSQL schema identifiers for the isolated catalog copy. Names are
 * validated then quoted; they are never interpolated raw into SQL.
 */

const SCHEMA_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

export class LegacyImportError extends Error {
  readonly code: string;
  readonly field?: string;
  constructor(code: string, message: string, field?: string) {
    super(message);
    this.name = 'LegacyImportError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }
}

export function conversionError(field: string, message: string): LegacyImportError {
  return new LegacyImportError('conversion_error', `${field}: ${message}`, field);
}

export function assertSchemaIdent(name: string, role: 'source' | 'target'): string {
  if (!SCHEMA_IDENT.test(name)) {
    throw new LegacyImportError(
      'invalid_schema',
      `${role} schema 必须匹配 /^[a-z_][a-z0-9_]{0,62}$/`
    );
  }
  return name;
}

export function quoteIdent(name: string): string {
  if (!SCHEMA_IDENT.test(name)) {
    throw new LegacyImportError('invalid_schema', '无效的 SQL 标识符');
  }
  return `"${name}"`;
}

export function qualifyTable(schema: string, table: string): string {
  if (!SCHEMA_IDENT.test(table)) {
    throw new LegacyImportError('invalid_schema', `无效的表标识符`);
  }
  return `${quoteIdent(schema)}."${table}"`;
}

export function assertDistinctSchemas(sourceSchema: string, targetSchema: string): void {
  const source = assertSchemaIdent(sourceSchema, 'source');
  const target = assertSchemaIdent(targetSchema, 'target');
  if (source === target) {
    throw new LegacyImportError('source_target_identical', '源与目标 schema 必须不同；源保持只读');
  }
  if (target === 'public') {
    throw new LegacyImportError(
      'invalid_schema',
      '目标 schema 不能是 public；隔离演练与切换只写入自有 schema'
    );
  }
}
