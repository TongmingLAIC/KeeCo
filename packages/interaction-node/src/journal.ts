import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync
} from 'node:fs';
import { dirname } from 'node:path';
import type { NodeEffectRecord } from '@keeco/interaction-contracts';
import { nodeEffectRecordSchema } from '@keeco/interaction-contracts';
import type { OperationKey } from '@keeco/interaction-contracts';

/**
 * Node-local persistent journal (design §14 / §"本地存储", WP10 step 3).
 *
 * Stores operation acceptance, effect settlement and cancel tombstones — the
 * node's own dedupe and crash-recovery truth. It deliberately does NOT copy
 * the business account database. An unreadable journal is never treated as
 * "no history": recovery is blocked with the entries kept auditable
 * (`journal_unreadable`), matching the design's fault manual.
 */

export type JournalEntry =
  | {
      type: 'accept';
      /** Minted once, before the accept is journaled — retransmissions reuse it. */
      operationId: string;
      key: OperationKey;
      argsDigest: string;
      acceptedMs: number;
    }
  | ({ type: 'effect' } & NodeEffectRecord)
  | { type: 'cancel'; key: OperationKey; reason: string; cancelledMs: number };

export interface JournalLookup {
  readonly accepted: boolean;
  readonly operationId?: string | undefined;
  readonly argsDigest?: string | undefined;
  readonly effect?: NodeEffectRecord | undefined;
  readonly cancelled?: { reason: string; cancelledMs: number } | undefined;
}

export type JournalRead = { readable: true; lookup: JournalLookup } | { readable: false };

export class JournalUnreadableError extends Error {
  constructor(readonly cause: unknown) {
    super('node journal unreadable: recovery blocked, resource must be isolated');
  }
}

function keyId(key: OperationKey): string {
  return JSON.stringify([key.authorityDomain, key.nodeId, key.invocationId]);
}

function sameKey(a: OperationKey, b: OperationKey): boolean {
  return (
    a.authorityDomain === b.authorityDomain &&
    a.nodeId === b.nodeId &&
    a.invocationId === b.invocationId
  );
}

/** Replay + query surface shared by the memory and file implementations. */
export abstract class NodeJournal {
  protected entries: JournalEntry[] = [];

  /** Replays persisted entries; throws JournalUnreadableError on corruption. */
  protected replay(): void {
    this.entries = this.readPersisted();
  }

  protected abstract readPersisted(): JournalEntry[];

  /**
   * Persist BEFORE the in-memory push: a persist failure (disk full, closed
   * descriptor) must not leave a phantom entry the process treats as durable
   * — the exception propagates and the caller simply does not acknowledge.
   */
  append(entry: JournalEntry): void {
    this.persist(entry);
    this.entries.push(entry);
  }

  protected abstract persist(entry: JournalEntry): void;

  /** Release implementation resources; appending after close fails honestly. */
  close(): void {}

  /** Tolerant read: an unreadable journal reports itself, callers fail closed. */
  read(key: OperationKey): JournalRead {
    let accepted = false;
    let operationId: string | undefined;
    let argsDigest: string | undefined;
    let effect: NodeEffectRecord | undefined;
    let cancelled: JournalLookup['cancelled'];
    for (const entry of this.entries) {
      if (!sameKey(entry.key, key)) continue;
      if (entry.type === 'accept') {
        accepted = true;
        operationId = entry.operationId;
        argsDigest = entry.argsDigest;
      } else if (entry.type === 'effect') {
        effect = {
          operationId: entry.operationId,
          key: entry.key,
          argsDigest: entry.argsDigest,
          execution: entry.execution,
          effect: entry.effect,
          ...(entry.business ? { business: entry.business } : {})
        };
      } else {
        cancelled = { reason: entry.reason, cancelledMs: entry.cancelledMs };
      }
    }
    return { readable: true, lookup: { accepted, operationId, argsDigest, effect, cancelled } };
  }

  /** Keys accepted but not yet settled — the §14 reconcile query set. */
  unsettledKeys(): OperationKey[] {
    const settled = new Set(
      this.entries.filter((entry) => entry.type === 'effect').map((entry) => keyId(entry.key))
    );
    const out: OperationKey[] = [];
    const seen = new Set<string>();
    for (const entry of this.entries) {
      if (entry.type !== 'accept') continue;
      const id = keyId(entry.key);
      if (settled.has(id)) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(entry.key);
    }
    return out;
  }

  /** Settled effects, in append order — the retransmission set on reconnect. */
  settledEffects(): NodeEffectRecord[] {
    const out: NodeEffectRecord[] = [];
    const seen = new Set<string>();
    for (const entry of this.entries) {
      if (entry.type !== 'effect') continue;
      const id = keyId(entry.key);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        operationId: entry.operationId,
        key: entry.key,
        argsDigest: entry.argsDigest,
        execution: entry.execution,
        effect: entry.effect,
        ...(entry.business ? { business: entry.business } : {})
      });
    }
    return out;
  }
}

export class MemoryNodeJournal extends NodeJournal {
  protected readPersisted(): JournalEntry[] {
    return [];
  }

  protected persist(): void {
    /* memory only */
  }

  /** Test seam: simulate a journal that survives a process crash as-is. */
  snapshot(): readonly JournalEntry[] {
    return this.entries;
  }
}

/**
 * File-backed journal: JSONL append per entry, full replay on open. Every
 * append is write+fsync on a descriptor held for the journal's lifetime, so a
 * receipt the node has already sent is always backed by an entry that
 * survived an OS crash — without the fsync, a settled operation could vanish
 * from the page cache on power loss and a retransmission would re-execute it
 * (the at-most-once violation this journal exists to prevent; a process
 * crash alone was already safe, since the page cache survives the process).
 * A single trailing partial line (torn write) is tolerated — it is dropped;
 * anything else that fails to parse is corruption and blocks recovery.
 */
export class FileNodeJournal extends NodeJournal {
  private readonly path: string;
  private fd: number;

  constructor(path: string) {
    super();
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) this.replay();
    else writeFileSync(path, '');
    this.fd = openSync(path, 'a');
  }

  protected readPersisted(): JournalEntry[] {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      throw new JournalUnreadableError(error);
    }
    const out: JournalEntry[] = [];
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line === '') continue; // separator / final newline
      // Only the LAST content line may be a torn write; anything else that
      // fails to parse is corruption.
      const isLastContent = lines.slice(index + 1).every((later) => later === '');
      try {
        out.push(this.parseEntry(line));
      } catch (error) {
        if (isLastContent) continue; // torn tail: drop
        throw new JournalUnreadableError(error);
      }
    }
    return out;
  }

  private parseEntry(line: string): JournalEntry {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed.type === 'accept')
      return {
        type: 'accept',
        operationId: String(parsed.operationId),
        key: parsed.key as OperationKey,
        argsDigest: String(parsed.argsDigest),
        acceptedMs: Number(parsed.acceptedMs)
      };
    if (parsed.type === 'cancel')
      return {
        type: 'cancel',
        key: parsed.key as OperationKey,
        reason: String(parsed.reason),
        cancelledMs: Number(parsed.cancelledMs)
      };
    const effect = nodeEffectRecordSchema.parse({
      operationId: parsed.operationId,
      key: parsed.key,
      argsDigest: parsed.argsDigest,
      execution: parsed.execution,
      effect: parsed.effect,
      ...(parsed.business ? { business: parsed.business } : {})
    });
    return { type: 'effect', ...effect };
  }

  protected persist(entry: JournalEntry): void {
    writeSync(this.fd, JSON.stringify(entry) + '\n');
    fsyncSync(this.fd);
  }

  override close(): void {
    if (this.fd === -1) return;
    closeSync(this.fd);
    this.fd = -1;
  }
}
