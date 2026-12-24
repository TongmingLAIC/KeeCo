import type { Call, Dispose, JsonObject, Page, PageRequest } from './call.js';

export interface Storage {
  /** Encrypted, and separated by installation and by the account that owns the record. */
  collection<T extends JsonObject>(name: string): Collection<T>;
  /**
   * Reaches only the tables this plugin declares, and only in plugins shipped with a release.
   * Installation and authorization are checked again before the commit; a refusal rolls back.
   * Jobs scheduled and canceled with the same call meanwhile commit with it. Await nothing slow
   * besides `sql`.
   */
  transaction<T>(call: Call, run: (sql: PluginSql) => Promise<T>): Promise<T>;
}

/** An id is stored in the clear, so it holds nothing private. */
export interface Collection<T extends JsonObject> {
  get(call: Call, id: string): Promise<StoredRecord<T> | null>;
  list(call: Call, page?: PageRequest): Promise<Page<StoredRecord<T>>>;
  /** A null revision creates the record. A stale one rejects with `conflict` and changes nothing. */
  put(call: Call, id: string, value: T, revision: number | null): Promise<StoredRecord<T>>;
  delete(call: Call, id: string, revision: number): Promise<void>;
}
export interface StoredRecord<T extends JsonObject> {
  readonly id: string;
  readonly revision: number;
  readonly value: T;
}

export interface PluginSql {
  /** Every statement on an owned table filters by this value and writes it. */
  readonly owner: string;
  /** The column that holds `owner`: accounts own the rows of a server, a device owner its own. */
  readonly ownerColumn: 'account_id' | 'owner_id';
  /** Parameters are `?`, a timestamp is ISO-8601 UTC text, a boolean is 0 or 1 and JSON is text. */
  query<Row extends object>(
    text: string,
    params?: readonly (string | number | Uint8Array | null)[]
  ): Promise<readonly Row[]>;
}

export interface Files {
  read(call: Call, file: FileRef): Promise<ReadableStream<Uint8Array>>;
  write(call: Call, file: NewFile): Promise<FileRef>;
}
export interface FileRef {
  readonly id: string;
  readonly version: string;
}
export interface NewFile {
  readonly name: string;
  readonly mediaType: string;
  readonly body: Uint8Array | ReadableStream<Uint8Array>;
  /** Hands the file to the person as a result of the current session. */
  readonly deliver?: boolean;
}

export interface Resources {
  kind(id: string, handler: ResourceHandler): Dispose;
  record(call: Call, use: ResourceUse): Promise<void>;
}

/** The kernel stores these fields and never the object they point at. */
export interface ResourceRef {
  readonly kind: string;
  readonly id: string;
  readonly version?: string;
  readonly digest?: string;
}
export interface ResourceUse {
  readonly ref: ResourceRef;
  readonly role: 'read' | 'changed' | 'delivered';
}
export interface ResourceHandler {
  /**
   * The owner's own access rule, asked after the kernel has accepted the installation, the
   * principal and the policy. It can only refuse; it cannot widen what the kernel accepted.
   */
  allows(call: Call, ref: ResourceRef, action: string): Promise<boolean>;
  read(call: Call, ref: ResourceRef): Promise<ResourceView>;
  verify(call: Call, ref: ResourceRef): Promise<'current' | 'changed' | 'missing'>;
  /** Replaces the full result once a conversation is shortened. */
  summarize(use: ResourceUse): string;
}
export interface ResourceView {
  readonly ref: ResourceRef;
  readonly title: string;
  readonly text: string;
}
