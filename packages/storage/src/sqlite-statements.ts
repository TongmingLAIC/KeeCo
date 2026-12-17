import type { StatementSync } from 'node:sqlite';

// Owner DML, DDL, and commits made by other connections respectively.
export const setupRevision = `(SELECT total_changes() || ':' || schema_version || ':' || data_version
  FROM pragma_schema_version, pragma_data_version)`;

/** Ordinary row writes (including CTE-prefixed DML) do not invalidate prepared reads;
 * only schema or connection-level changes do. Anything unclassified clears conservatively. */
const DIRECT_ROW_WRITE = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE']);
// SQLite treats non-ASCII bytes as identifier characters.
const IDENTIFIER_START = /[A-Za-z_\u0080-\uFFFF]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$\u0080-\uFFFF]/;

function isRowWriteSql(sql: string): boolean {
  let i = 0;
  const len = sql.length;
  let depth = 0;
  let sawWith = false;
  let sawAs = false;
  let expectMainOrComma = false;
  let sawWriteVerb = false;

  const skipIgnored = () => {
    while (i < len) {
      const ch = sql[i]!;
      if (ch <= ' ') {
        i++;
        continue;
      }
      if (ch === '-' && sql[i + 1] === '-') {
        i += 2;
        while (i < len && sql[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && sql[i + 1] === '*') {
        const end = sql.indexOf('*/', i + 2);
        i = end === -1 ? len : end + 2;
        continue;
      }
      break;
    }
  };

  const skipQuoted = (quote: string) => {
    i++;
    while (i < len) {
      if (sql[i] === quote) {
        i++;
        if (sql[i] === quote) i++;
        else break;
      } else {
        i++;
      }
    }
  };

  while (i < len) {
    skipIgnored();
    if (i >= len) break;
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      skipQuoted(ch);
      continue;
    }
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      i = end === -1 ? len : end + 1;
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) return false;
      depth--;
      if (sawWith && !sawWriteVerb && depth === 0 && sawAs) {
        expectMainOrComma = true;
        sawAs = false;
      }
      i++;
      continue;
    }
    if (depth > 0) {
      i++;
      continue;
    }
    if (ch === ';') {
      i++;
      skipIgnored();
      return i < len ? false : sawWriteVerb && depth === 0;
    }
    if (ch === ',') {
      if (sawWith && !sawWriteVerb && expectMainOrComma) expectMainOrComma = false;
      i++;
      continue;
    }
    if (IDENTIFIER_START.test(ch)) {
      const start = i;
      while (i < len && IDENTIFIER_PART.test(sql[i]!)) i++;
      const identifier = sql.slice(start, i);
      const word = /[\u0080-\uFFFF]/.test(identifier) ? identifier : identifier.toUpperCase();
      if (sawWriteVerb) continue;
      if (!sawWith) {
        if (DIRECT_ROW_WRITE.has(word)) {
          sawWriteVerb = true;
          continue;
        }
        if (word === 'WITH') {
          sawWith = true;
          continue;
        }
        return false;
      }
      if (expectMainOrComma) {
        if (DIRECT_ROW_WRITE.has(word)) {
          sawWriteVerb = true;
          expectMainOrComma = false;
          continue;
        }
        return false;
      }
      if (word === 'AS') sawAs = true;
      continue;
    }
    i++;
  }
  return sawWriteVerb && depth === 0;
}

/** Worker-owned SQL compilation. Every execution still binds and reads afresh. */
export class SqliteStatements {
  private readonly entries = new Map<string, { statement: StatementSync; bytes: number }>();
  private bytes = 0;
  constructor(
    private readonly compile: (sql: string) => StatementSync,
    readonly capacity = 128,
    readonly maxBytes = 256 * 1024
  ) {
    if (
      !Number.isSafeInteger(capacity) ||
      capacity < 1 ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1
    )
      throw new Error('sqlite_statement_cache_capacity_invalid');
  }

  prepare(sql: string): StatementSync {
    // SELECT keeps its compiled form across ordinary DML: SQLite re-stepped
    // statements observe each transaction's data afresh. Schema, PRAGMA and
    // ATTACH-class statements (and anything not recognized as SELECT or plain
    // DML) start a fresh compilation interval so a cached read can never run
    // against a stale connection or schema shape.
    if (!/^\s*SELECT\b/i.test(sql)) {
      if (!isRowWriteSql(sql)) this.clear();
      return this.compile(sql);
    }
    const previous = this.entries.get(sql);
    if (previous) {
      this.entries.delete(sql);
      this.entries.set(sql, previous);
      return previous.statement;
    }
    const statement = this.compile(sql);
    const bytes = Buffer.byteLength(sql);
    if (bytes > this.maxBytes) return statement;
    this.entries.set(sql, { statement, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.capacity || this.bytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value!;
      this.entries.delete(oldest[0]);
      this.bytes -= oldest[1].bytes;
    }
    return statement;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }
}
