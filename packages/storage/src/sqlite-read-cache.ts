import type { SqliteResult, SqliteStatement } from './sqlite.js';

const MAX_AGE_MS = 1_000;
const MAX_SIZE = 32 * 1024 * 1024;
const MAX_KEY = 64 * 1024;

/** Reads whose answer depends on more than the stored rows, or on state outside a commit. */
const VOLATILE =
  /\b(?:random|randomblob|changes|total_changes|last_insert_rowid|date|time|datetime|julianday|unixepoch|strftime|timediff|load_extension|sqlite_\w+)\s*\(|\bcurrent_(?:time|date|timestamp)\b|\bpragma_/i;

const copy = ({ rows, changes }: SqliteResult): SqliteResult => ({
  rows: rows.map((row) => ({ ...row })),
  changes
});

/** What a write can change beyond the table it names. Names are lower case. */
export interface TableEffects {
  /**
   * Every ordinary table, with all the tables a write to it changes through triggers, itself
   * included; undefined when that is not known. A write to anything else may change any answer.
   */
  readonly tables: ReadonlyMap<string, readonly string[] | undefined>;
  /** Views and virtual tables: their rows come from other tables. */
  readonly derived: ReadonlySet<string>;
  /** Tables whose deleted rows also change the rows that reference them. */
  readonly onDelete: ReadonlySet<string>;
  /** Tables whose changed keys also change the rows that reference them. */
  readonly onUpdate: ReadonlySet<string>;
}

export function tableEffects(
  schema: readonly { type: unknown; name: unknown; tbl_name: unknown; sql: unknown }[]
): TableEffects {
  const names = new Set<string>();
  const derived = new Set<string>();
  const onDelete = new Set<string>();
  const onUpdate = new Set<string>();
  const triggers = new Map<string, string[]>();
  for (const { type, name, tbl_name: table, sql } of schema) {
    const own = String(name).toLowerCase();
    const text = String(sql);
    if (type === 'trigger') {
      const on = String(table).toLowerCase();
      triggers.set(on, [...(triggers.get(on) ?? []), text]);
    } else if (type === 'view' || /^\s*CREATE\s+VIRTUAL\b/i.test(text)) derived.add(own);
    else if (type === 'table') {
      names.add(own);
      for (const [, parent, actions] of text.matchAll(
        /\bREFERENCES\s+["'`[]?(\w+)["'`\]]?\s*(?:\([^)]*\))?([^,]*)/gi
      )) {
        const key = parent!.toLowerCase();
        if (/\bON\s+DELETE\s+(?:CASCADE|SET)\b/i.test(actions!)) onDelete.add(key);
        if (/\bON\s+UPDATE\s+(?:CASCADE|SET)\b/i.test(actions!)) onUpdate.add(key);
      }
    }
  }
  const tables = new Map<string, readonly string[] | undefined>();
  for (const name of names) {
    const changed = new Set([name]);
    let known = true;
    for (const table of changed)
      for (const sql of triggers.get(table) ?? []) {
        const body = sql.slice(sql.search(/\bBEGIN\b/i));
        for (const [, verb, target] of body.matchAll(
          /\b(INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["'`[]?(\w+)/gi
        )) {
          const next = target!.toLowerCase();
          // The conflict clause of an insert, whose table is already listed.
          if (next === 'set') continue;
          const deletes = /^DELETE/i.test(verb!) || /\bREPLACE\b/i.test(body);
          if (!names.has(next) || onUpdate.has(next) || (deletes && onDelete.has(next)))
            known = false;
          changed.add(next);
        }
      }
    tables.set(name, known ? [...changed] : undefined);
  }
  return { tables, derived, onDelete, onUpdate };
}

/** The table a statement writes, when its text names exactly one. */
const TARGET =
  /^\s*(INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+(["`]?)(\w+)\2(?![\w."`])/i;

interface ReadShape {
  readonly repeatable: boolean;
  /** Tables the text can read; undefined when any write may change the answer. */
  readonly tables: readonly string[] | undefined;
}

/** Identifies a read together with the guards it must also satisfy. */
export interface ReadKey {
  readonly text: string;
  readonly sql: readonly string[];
}

interface Answer {
  readonly results: SqliteResult[];
  readonly at: number;
  readonly size: number;
  readonly version: number;
  readonly tables: ReadonlySet<string> | undefined;
}

/**
 * Answers to repeated reads. The owner lock makes this process the only writer, so an identical
 * read returns identical rows until a table it names is written. A write whose effects are not
 * fully known drops every answer; authorization reads therefore never outlive a revocation.
 */
export class SqliteReadCache {
  private version = 0;
  private changedAll = 0;
  private readonly changed = new Map<string, number>();
  private size = 0;
  private readonly answers = new Map<string, Answer>();
  private readonly shapes = new Map<string, ReadShape>();
  private effects: TableEffects | undefined;
  private schemaVersion = 0;

  /** Drops every answer. */
  invalidate(): void {
    this.changedAll = ++this.version;
    this.changed.clear();
    this.size = 0;
    this.answers.clear();
  }

  /** Drops the answers these statements can change. */
  written(statements: readonly SqliteStatement[]): void {
    const targets: string[] = [];
    let all = false;
    for (const { sql, script } of statements) {
      const target = script ? null : TARGET.exec(sql);
      if (!target) {
        // Anything that is not a row change may change the schema.
        if (script || !/^\s*WITH\b/i.test(sql)) {
          this.effects = undefined;
          this.schemaVersion++;
        }
        all = true;
        continue;
      }
      const table = target[3]!.toLowerCase();
      const changes = this.effects?.tables.get(table);
      const deletes = /^DELETE/i.test(target[1]!) || /\bREPLACE\b/i.test(sql);
      const updates = deletes || /\bUPDATE\b/i.test(sql);
      if (
        !changes ||
        (deletes && this.effects!.onDelete.has(table)) ||
        (updates && this.effects!.onUpdate.has(table))
      )
        all = true;
      else targets.push(...changes);
    }
    if (all) return this.invalidate();
    const version = ++this.version;
    for (const table of targets) this.changed.set(table, version);
  }

  /**
   * Set while the effects of writes are unknown and these ones leave the schema alone. Pass it
   * the description of the schema as it is once they ran.
   */
  describe(statements: readonly SqliteStatement[]): ((effects: TableEffects) => void) | undefined {
    if (this.effects || statements.some(({ sql, script }) => script || !TARGET.test(sql)))
      return undefined;
    const schemaVersion = this.schemaVersion;
    return (found) => {
      if (this.effects || schemaVersion !== this.schemaVersion) return;
      this.effects = found;
      this.shapes.clear();
      this.invalidate();
    };
  }

  /** Undefined when these reads have to run. */
  key(
    statements: readonly SqliteStatement[],
    guards: readonly SqliteStatement[]
  ): ReadKey | undefined {
    const parts: unknown[] = [guards.length];
    const texts: string[] = [];
    let length = 0;
    for (const { sql, params = [], script, expectRows, beforeCommit } of [
      ...guards,
      ...statements
    ]) {
      if (script || !this.shape(sql).repeatable) return undefined;
      for (const value of params) {
        if (typeof value === 'string') length += value.length;
        else if (value !== null && !Number.isFinite(value)) return undefined;
      }
      if ((length += sql.length) > MAX_KEY) return undefined;
      texts.push(sql);
      parts.push(sql, params, expectRows ?? null, beforeCommit ?? false);
    }
    return { text: JSON.stringify(parts), sql: texts };
  }

  get({ text }: ReadKey): SqliteResult[] | undefined {
    const answer = this.answers.get(text);
    if (!answer || performance.now() - answer.at > MAX_AGE_MS || !this.isCurrent(answer))
      return undefined;
    return answer.results.map(copy);
  }

  /** Call before the read is posted; the returned function keeps its answer if it is still current. */
  begin({ text, sql }: ReadKey): (results: SqliteResult[]) => void {
    const version = this.version;
    const at = performance.now();
    return (results) => {
      const tables = this.tablesOf(sql);
      if (!this.isCurrent({ version, tables })) return;
      let size = text.length;
      for (const { rows } of results)
        for (const row of rows)
          for (const [name, value] of Object.entries(row)) {
            if (value instanceof Uint8Array) return;
            size += name.length + (typeof value === 'string' ? value.length : 8);
          }
      const previous = this.answers.get(text);
      if (previous) {
        this.answers.delete(text);
        this.size -= previous.size;
      }
      for (const [oldest, answer] of this.answers) {
        if (this.size + size <= MAX_SIZE && at - answer.at <= MAX_AGE_MS) break;
        this.answers.delete(oldest);
        this.size -= answer.size;
      }
      if (size > MAX_SIZE) return;
      this.size += size;
      this.answers.set(text, { results: results.map(copy), at, size, version, tables });
    };
  }

  private isCurrent({ version, tables }: Pick<Answer, 'version' | 'tables'>): boolean {
    if (this.changedAll > version) return false;
    if (!tables) return this.version === version;
    for (const table of tables) if ((this.changed.get(table) ?? 0) > version) return false;
    return true;
  }

  private tablesOf(texts: readonly string[]): ReadonlySet<string> | undefined {
    const tables = new Set<string>();
    for (const sql of texts) {
      const read = this.shape(sql).tables;
      if (!read) return undefined;
      for (const table of read) tables.add(table);
    }
    return tables;
  }

  private shape(sql: string): ReadShape {
    let shape = this.shapes.get(sql);
    if (!shape) {
      const words = new Set(sql.toLowerCase().match(/\w+/g));
      const { effects } = this;
      shape = {
        // A CTE may end in a write, so only its leading keyword is not enough.
        repeatable:
          /^\s*(?:SELECT|WITH)\b/i.test(sql) &&
          !/\b(?:INSERT|UPDATE|DELETE|REPLACE\s+INTO)\b/i.test(sql) &&
          !VOLATILE.test(sql),
        tables:
          !effects || [...words].some((word) => effects.derived.has(word) || /^sqlite_/.test(word))
            ? undefined
            : [...words].filter((word) => effects.tables.has(word))
      };
      if (this.shapes.size >= 4_096) this.shapes.clear();
      this.shapes.set(sql, shape);
    }
    return shape;
  }
}
