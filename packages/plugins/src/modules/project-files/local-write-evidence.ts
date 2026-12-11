import { createHash, randomBytes } from 'node:crypto';
import { constants, linkSync, lstatSync, renameSync, unlinkSync, rmdirSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  NativeToolDispatchReference,
  ProjectFileChange,
  ProjectFileView
} from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';
import { unconfirmedEffect } from '@keeco/session/portable';
import { ProjectError, lineChangeStat, type ProjectActor } from '../sessions/index.js';

const conflict = () =>
  new ProjectError('project_file_version_conflict', '文件或写入凭据已变化，请核对项目文件。');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function stat(path: string) {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!entry) return null;
  // Require a filesystem with stable file numbers and birth times. Persist as
  // decimal strings: inode numbers and nanosecond times exceed JS safe integers.
  if (!entry.ino || entry.birthtimeNs <= 0n || entry.isSymbolicLink()) throw conflict();
  return {
    identity: [entry.dev, entry.ino, entry.birthtimeNs].join('/'),
    revision: [entry.size, entry.mode, entry.mtimeNs, entry.ctimeNs].join('/'),
    modified: String(entry.mtimeNs),
    links: Number(entry.nlink),
    directory: entry.isDirectory(),
    file: entry.isFile()
  };
}

export interface LocalWriteDispatch {
  native: NativeToolDispatchReference;
  sessionId: string;
  validate(): Promise<void>;
}

type Evidence = {
  scope: string;
  prepared: boolean;
  mode: number;
  parent: string;
  directory: string;
  before: ReturnType<typeof stat>;
  stage: string;
  stageDirectory: string;
  staged: NonNullable<ReturnType<typeof stat>>;
  /** Lines the first execution added and removed; a replay returns the same figure. */
  changes?: ReturnType<typeof lineChangeStat>;
};

/** Reclaim only the exact host-created private stage in its original parent.
 * An unrelated replacement, even one with the same content, belongs to its owner. */
export function discardLocalWriteStage(record: string) {
  const e = JSON.parse(record) as Evidence;
  if (typeof e.directory !== 'string') return;
  if (!/^\.keeco-write-[a-f0-9]{32}$/.test(e.stage) || stat(e.directory)?.identity !== e.parent)
    return;
  const directory = join(e.directory, e.stage);
  if (!e.stageDirectory) {
    const prior = stat(directory);
    if (prior?.identity === e.staged.identity && prior.links === 1 && prior.file)
      unlinkSync(directory);
    return;
  }
  if (stat(directory)?.identity !== e.stageDirectory) return;
  const path = join(directory, 'content');
  const current = stat(path);
  if (current) {
    if (current.identity !== e.staged.identity || current.links !== 1 || !current.file) return;
    unlinkSync(path);
  }
  try {
    rmdirSync(directory);
  } catch (error) {
    // Unknown entries may have been placed there by another local application.
    if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error;
  }
}

const domain = 'local-folder-write-evidence';
const initialSchema = `CREATE TABLE local_folder_write_evidence (
      run_id TEXT NOT NULL, call_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
      runtime_session_id TEXT NOT NULL, binding_digest TEXT NOT NULL,
      original_fence TEXT NOT NULL, active_fence TEXT NOT NULL, original_generation INTEGER NOT NULL,
      evidence TEXT NOT NULL, file_result TEXT, PRIMARY KEY(run_id,call_id))`;
const unfencedSchema = initialSchema.replace('active_fence TEXT NOT NULL, ', '');
const reviewedSchema = initialSchema.replace(
  'evidence TEXT NOT NULL, file_result',
  'evidence TEXT NOT NULL, reviewed_inputs TEXT, file_result'
);
const currentSchema = reviewedSchema.replace(
  'PRIMARY KEY(run_id,call_id))',
  `PRIMARY KEY(run_id,call_id),
      FOREIGN KEY(run_id,call_id) REFERENCES agent_call_correlations(run_id,call_id) ON DELETE CASCADE)`
);

/** Keep the first applied DDL and its checksum immutable. Development hosts
 * also produced other identified v1 forms during the original rollout.
 * Move each to v2 transactionally, retaining reviewed inputs when present. */
export async function initializeLocalWriteEvidence(db: SqliteDatabase) {
  // A filesystem-only composition has no Run authority to reference.
  if (
    !(
      await db.query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_call_correlations'"
      )
    ).rows.length
  )
    return;
  const version = Number(
    (await db.query('SELECT version FROM keeco_schema_versions WHERE domain=?', [domain])).rows[0]
      ?.version ?? 0
  );
  const recorded = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1', [
      domain
    ])
  ).rows[0]?.checksum;
  const original =
    version === 0
      ? initialSchema
      : [unfencedSchema, initialSchema, reviewedSchema, currentSchema].find(
          (sql) => digest(Buffer.from(JSON.stringify([{ sql }]))) === recorded
        );
  if (!original) throw new Error('local_folder_write_evidence_migration_checksum_mismatch');
  if (version <= 1) await db.migrate(domain, 1, [{ sql: original }]);
  const table = 'local_folder_write_evidence';
  await db.migrate(domain, 2, [
    {
      sql: currentSchema.replace('CREATE TABLE ' + table + ' (', 'CREATE TABLE ' + table + '_v2 (')
    },
    {
      sql: `INSERT INTO local_folder_write_evidence_v2
      SELECT run_id,call_id,attempt_id,runtime_session_id,binding_digest,original_fence,${original === unfencedSchema ? 'original_fence' : 'active_fence'},original_generation,
      evidence,${original === unfencedSchema || original === initialSchema ? 'NULL' : 'reviewed_inputs'},file_result FROM local_folder_write_evidence`
    },
    { sql: 'DROP TABLE local_folder_write_evidence' },
    { sql: 'ALTER TABLE local_folder_write_evidence_v2 RENAME TO local_folder_write_evidence' }
  ]);
}

/** The file owner records physical evidence only. The Run correlation remains
 * the sole authority for execution, writer adoption, and the model receipt. */
export async function writeLocalFileOnce(input: {
  db: SqliteDatabase;
  dispatch: LocalWriteDispatch;
  projectId: string;
  actor: ProjectActor;
  path: string;
  content: string;
  expectedVersion: number;
  absolute: string;
  read(): Promise<{ bytes: Buffer; mode: number } | null>;
  observe(bytes: Buffer | null): Promise<ProjectFileView>;
  validate(): Promise<void>;
}): Promise<ProjectFileChange> {
  const { db, dispatch, absolute, content, expectedVersion } = input;
  const ref = dispatch.native;
  const keys = [ref.runId, ref.callId];
  const next = Buffer.from(content);
  const scope = JSON.stringify([
    input.actor.tenantId,
    input.actor.userId,
    dispatch.sessionId,
    input.projectId,
    input.path,
    expectedVersion,
    digest(next)
  ]);
  const row = (
    await db.query('SELECT * FROM local_folder_write_evidence WHERE run_id=? AND call_id=?', keys)
  ).rows[0];
  // Once an evidence record exists, the run ledger accepts only a success or an
  // unknown effect for this call. Every later failure is therefore unconfirmed.
  let recorded = !!row;
  const write = async (): Promise<ProjectFileChange> => {
    let evidence: Evidence;
    const directory = dirname(absolute);
    if (row) {
      evidence = JSON.parse(String(row.evidence));
      if (
        row.active_fence !== ref.writerFence ||
        row.attempt_id !== ref.attemptId ||
        row.binding_digest !== ref.bindingDigest ||
        row.runtime_session_id !== ref.runtimeSessionId ||
        evidence.scope !== scope ||
        evidence.parent !== stat(directory)?.identity
      )
        throw conflict();
      await input.validate();
      if (
        row.reviewed_inputs &&
        (
          await db.query(
            `SELECT 1 FROM agent_run_inputs WHERE run_id=?
      AND (processed_at IS NULL OR processed_event_seq IS NULL) AND (session_event_seq IS NULL OR accepted_at IS NULL
      OR legacy_processed_at IS NOT NULL OR input_id NOT IN (SELECT value FROM json_each(?))) LIMIT 1`,
            [ref.runId, String(row.reviewed_inputs)]
          )
        ).rows.length
      )
        throw new Error('input-pending');
      if (row.file_result) return JSON.parse(String(row.file_result)) as ProjectFileChange;
    } else {
      const before = stat(absolute);
      const original = await input.read();
      const observed = await input.observe(original?.bytes ?? null);
      if (original ? observed.version !== expectedVersion : expectedVersion !== 0) throw conflict();
      if (original && (original.bytes.includes(0) || !isUtf8(original.bytes)))
        throw new ProjectError('project_file_invalid_path', '二进制文件不能通过文本工具修改。');
      if (JSON.stringify(before) !== JSON.stringify(stat(absolute))) throw conflict();
      const stage = '.keeco-write-' + randomBytes(16).toString('hex');
      const privateDirectory = join(directory, stage);
      await mkdir(privateDirectory, { mode: 0o700 });
      const parent = stat(directory);
      const privateStat = stat(privateDirectory);
      if (!parent?.directory || !privateStat?.directory) throw conflict();
      const temporary = join(privateDirectory, 'content');
      const file = await open(temporary, 'wx', 0o600);
      const created = stat(temporary);
      if (!created?.file) {
        await file.close();
        throw conflict();
      }
      // Record the allocated inode before placing any user content in it. A
      // process death during staging can resume from this empty/partial file.
      evidence = {
        scope,
        prepared: false,
        mode: original?.mode ?? 0o600,
        parent: parent.identity,
        directory,
        before,
        stage,
        stageDirectory: privateStat.identity,
        staged: created,
        changes: lineChangeStat(original ? original.bytes.toString('utf8') : null, content)
      };
      try {
        await file.close();
        await input.validate();
        await db.query(
          `INSERT INTO local_folder_write_evidence
        (run_id,call_id,attempt_id,runtime_session_id,binding_digest,original_fence,active_fence,original_generation,evidence)
        VALUES (?,?,?,?,?,?,?,?,?)`,
          [
            ...keys,
            ref.attemptId,
            ref.runtimeSessionId,
            ref.bindingDigest,
            ref.writerFence,
            ref.writerFence,
            ref.generation,
            JSON.stringify(evidence)
          ]
        );
      } catch (error) {
        discardLocalWriteStage(JSON.stringify(evidence));
        throw error;
      }
      recorded = true;
    }
    if (!/^\.keeco-write-[a-f0-9]{32}$/.test(evidence.stage)) throw conflict();
    // The first v1 owner staged a single file directly in the parent, then
    // recorded the fully synced inode. No unprepared content used that form.
    const legacyStage = !evidence.stageDirectory;
    const privateDirectory = join(directory, evidence.stage);
    const temporary = legacyStage ? privateDirectory : join(privateDirectory, 'content');
    await input.validate();
    if (stat(directory)?.identity !== evidence.parent) throw conflict();
    const stageDirectory = legacyStage ? null : stat(privateDirectory);
    if (stageDirectory && stageDirectory.identity !== evidence.stageDirectory) throw conflict();
    if (evidence.prepared === false) {
      if (
        stageDirectory?.identity !== evidence.stageDirectory ||
        JSON.stringify(stat(absolute)) !== JSON.stringify(evidence.before)
      )
        throw conflict();
      // A process can die after restoring a read-only final mode but before
      // sealing the staged revision. Re-open only that same still-private inode.
      let writable = true;
      const file = await open(temporary, constants.O_RDWR | constants.O_NOFOLLOW).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error;
        writable = false;
        return open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW);
      });
      try {
        const fd = await file.stat({ bigint: true });
        if (
          [fd.dev, fd.ino, fd.birthtimeNs].join('/') !== evidence.staged.identity ||
          fd.nlink !== 1n ||
          !fd.isFile()
        )
          throw conflict();
        if (writable) {
          await file.truncate(0);
          await file.writeFile(next);
          await file.chmod(
            evidence.mode ??
              (evidence.before ? Number(evidence.before.revision.split('/')[1]) & 0o777 : 0o600)
          );
          await file.sync();
        } else if (
          fd.size !== BigInt(next.length) ||
          Number(fd.mode & 0o777n) !== evidence.mode ||
          !(await file.readFile()).equals(next)
        )
          throw conflict();
      } finally {
        await file.close();
      }
      const ready = stat(temporary);
      if (ready?.identity !== evidence.staged.identity || ready.links !== 1) throw conflict();
      evidence = { ...evidence, staged: ready, prepared: true };
      await db.query(
        'UPDATE local_folder_write_evidence SET evidence=? WHERE run_id=? AND call_id=?',
        [JSON.stringify(evidence), ...keys]
      );
      await input.validate();
      if (
        stat(directory)?.identity !== evidence.parent ||
        stat(privateDirectory)?.identity !== evidence.stageDirectory
      )
        throw conflict();
    }
    const current = stat(absolute);
    const staged = stat(temporary);
    // rename consumes the staged directory entry. An independently produced
    // file with the same bytes cannot satisfy physical identity and provenance.
    if (current?.identity === evidence.staged.identity) {
      if (!current.file || current.modified !== evidence.staged.modified) throw conflict();
      // link-based create may have died between its two synchronous syscalls.
      if (staged) {
        if (evidence.before || staged.identity !== current.identity || current.links !== 2)
          throw conflict();
        unlinkSync(temporary);
      }
    } else {
      if (
        JSON.stringify(staged) !== JSON.stringify(evidence.staged) ||
        JSON.stringify(current) !== JSON.stringify(evidence.before)
      )
        throw conflict();
      if (evidence.before) renameSync(temporary, absolute);
      else {
        linkSync(temporary, absolute);
        unlinkSync(temporary);
      }
    }
    if (stageDirectory) discardLocalWriteStage(JSON.stringify(evidence));
    const installed = stat(absolute);
    if (installed?.identity !== evidence.staged.identity || installed.links !== 1) throw conflict();
    const verified = await input.read();
    if (
      !verified ||
      !verified.bytes.equals(next) ||
      JSON.stringify(stat(absolute)) !== JSON.stringify(installed)
    )
      throw conflict();
    await input.validate();
    const file: ProjectFileChange = {
      ...(await input.observe(verified.bytes)),
      ...(evidence.changes ? { changes: evidence.changes } : {})
    };
    await db.query(
      'UPDATE local_folder_write_evidence SET file_result=? WHERE run_id=? AND call_id=?',
      [JSON.stringify(file), ...keys]
    );
    return file;
  };
  try {
    return await write();
  } catch (error) {
    throw recorded ? unconfirmedEffect(error) : error;
  }
}
