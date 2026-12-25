import { recordedResultKind } from './helpers/recorded-results.js';
import { expect, it, vi } from 'vitest';
import { isDeepStrictEqual } from 'node:util';
import { jsonDomainDeepEqual } from '@keeco/contracts/json-domain';
import {
  requireDefaultAgentRuntimeDeepEqual,
  setDefaultAgentRuntimeDeepEqual
} from '@keeco/agent-runtime/portable';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import * as evidenceOwner from '../packages/execution-plane/src/session-evidence.js';
import { recordedHistoryAuthorizer } from '../packages/execution-plane/src/recorded-results.js';
import { evidenceFixture } from './fixtures/session-evidence.js';

type Scope = evidenceOwner.SessionEvidenceSourceScope;

it('revokes a detached consumer at the original SQLite boundary after the source callback ends', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-history-source-scope-'));
  const db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
  try {
    await db.query('CREATE TABLE effects(value TEXT)');
    const f = await evidenceFixture();
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    let child!: Promise<unknown>;
    const reader = new evidenceOwner.SessionEvidenceReader({
      store: f.store,
      messages: f.messages,
      authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
        evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
        child = db
          .withLifecycleCommitGuard(scope!, async () => {
            await wait;
            return db.query("INSERT INTO effects VALUES('escaped')");
          })
          .then(
            () => 'unexpected-write',
            (error: unknown) => error
          );
        return [true];
      }
    });
    await reader.read(f.run, f.evidence.reference, f.evidence.digest);
    release();
    expect(await child).toBeInstanceOf(Error);
    expect((await db.query('SELECT * FROM effects')).rows).toEqual([]);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('provides exact original evidence only during its source authorization callback', async () => {
  const f = await evidenceFixture();
  let saved: Scope | undefined;
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
      saved = scope;
      expect(scope?.active).toBe(true);
      evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
      evidenceOwner.assertSessionEvidenceSourceScope(
        scope,
        structuredClone(run),
        structuredClone(entries[0]!)
      );
      await Promise.resolve();
      evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
      return [true];
    }
  });
  await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).resolves.toEqual(
    f.evidence
  );
  expect(saved?.active).toBe(false);
  expect(() => evidenceOwner.assertSessionEvidenceSourceScope(saved, f.run, f.evidence)).toThrow(
    'session_evidence_source_scope_required'
  );
});

it.each([
  'clone',
  'run',
  'principal',
  'session',
  'binding',
  'receipt',
  'arguments',
  'source'
] as const)(
  'refuses a substituted %s before historical declaration consumption',
  async (change) => {
    const f = await evidenceFixture();
    const reader = new evidenceOwner.SessionEvidenceReader({
      store: f.store,
      messages: f.messages,
      authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
        const otherRun = { ...structuredClone(run), input: { ...structuredClone(run.input) } },
          other = { ...structuredClone(entries[0]!) };
        if (change === 'run') otherRun.id = 'other';
        if (change === 'principal')
          otherRun.input.principal = {
            ...otherRun.input.principal!,
            subject: { kind: 'user', id: 'other' }
          };
        if (change === 'session') otherRun.input.sessionContext!.sessionId = 'other';
        if (change === 'binding') otherRun.binding = { ...otherRun.binding!, tools: [] };
        if (change === 'receipt') other.content = '{}';
        if (change === 'arguments') other.arguments = '{}';
        if (change === 'source') other.runId = 'other';
        expect(() =>
          evidenceOwner.assertSessionEvidenceSourceScope(
            change === 'clone' ? { ...scope! } : scope,
            otherRun,
            other
          )
        ).toThrow('session_evidence_source_scope_required');
        evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
        return [true];
      }
    });
    await reader.read(f.run, f.evidence.reference, f.evidence.digest);
  }
);

it.each(['reject', 'abort'] as const)('revokes the scope immediately on %s', async (ending) => {
  const f = await evidenceFixture(),
    controller = new AbortController();
  let saved: Scope | undefined;
  const disposed = vi.fn();
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
      saved = scope;
      scope!.onDispose(disposed);
      if (ending === 'abort') {
        controller.abort();
        expect(scope?.active).toBe(false);
        expect(disposed).toHaveBeenCalledTimes(1);
        expect(() =>
          evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!)
        ).toThrow();
        return [true];
      }
      throw new Error('original_source_denied');
    }
  });
  await expect(
    reader.read(f.run, f.evidence.reference, f.evidence.digest, controller.signal)
  ).rejects.toThrow();
  expect(saved?.active).toBe(false);
  expect(disposed).toHaveBeenCalledTimes(1);
});

it('does not create a source scope for an altered original trace', async () => {
  const f = await evidenceFixture(),
    authorizeSources = vi.fn(async () => [true]);
  f.getCall.mockResolvedValueOnce({ ...f.trace, result: { changed: true } });
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources
  });
  await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
    'session_evidence_changed_or_unavailable'
  );
  expect(authorizeSources).not.toHaveBeenCalled();
});

it('forwards the same scoped proof and ancestry through the shared router', async () => {
  const f = await evidenceFixture();
  const authorizeSources = recordedHistoryAuthorizer(
    [
      {
        owner: recordedResultKind('office'),
        history: async (run, entries, _signal, ancestry, scope) => {
          expect(ancestry).toEqual([]);
          evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
          return [true];
        }
      }
    ],
    { runs: { readToolEvidence: async () => null }, reader: () => undefined }
  );
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources
  });
  await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).resolves.toEqual(
    f.evidence
  );
});

it('closes before the reader awaits final membership checks and runs every disposer', async () => {
  const f = await evidenceFixture();
  let saved: Scope | undefined;
  const revoked = vi.fn(),
    removed = vi.fn();
  const membership = f.store.listMemberships.bind(f.store);
  vi.spyOn(f.store, 'listMemberships').mockImplementation(async (...args) => {
    if (saved) {
      expect(saved.active).toBe(false);
      expect(revoked).toHaveBeenCalledTimes(1);
      expect(() =>
        evidenceOwner.assertSessionEvidenceSourceScope(saved, f.run, f.evidence)
      ).toThrow();
    }
    return membership(...args);
  });
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources: async (_run, _entries, _signal, _ancestry, scope) => {
      saved = scope;
      scope!.onDispose(() => {
        throw new Error('observer failed');
      });
      scope!.onDispose(revoked);
      scope!.onDispose(removed)();
      return [true];
    }
  });
  await reader.read(f.run, f.evidence.reference, f.evidence.digest);
  expect(removed).not.toHaveBeenCalled();
  const late = vi.fn();
  saved!.onDispose(late);
  expect(late).toHaveBeenCalledTimes(1);
});

it('does not turn verified provenance into a source permission grant', async () => {
  const f = await evidenceFixture();
  let saved: Scope | undefined;
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
      saved = scope;
      evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
      return ['unsupported'];
    }
  });
  await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
    'session_evidence_source_unsupported'
  );
  expect(saved?.active).toBe(false);
});

it.each(['run', 'principal', 'binding'] as const)(
  'refuses %s replacement while awaiting the original trace, before issuing a scope',
  async (change) => {
    const f = await evidenceFixture();
    const authorizeSources = vi.fn(async () => [true]);
    f.getCall.mockImplementationOnce(async () => {
      await Promise.resolve();
      if (change === 'run') f.run.id = 'changed';
      if (change === 'principal')
        f.run.input.principal = {
          ...f.run.input.principal!,
          subject: { kind: 'user', id: 'changed' }
        };
      if (change === 'binding') f.run.binding = { ...f.run.binding!, tools: [] };
      return f.trace;
    });
    const reader = new evidenceOwner.SessionEvidenceReader({
      store: f.store,
      messages: f.messages,
      authorizeSources
    });
    await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'session_evidence_context_changed'
    );
    expect(authorizeSources).not.toHaveBeenCalled();
  }
);

it('refuses caller context changes during the source callback or final membership await', async () => {
  for (const stage of ['source', 'tail']) {
    const f = await evidenceFixture();
    let authorized = false;
    const membership = f.store.listMemberships.bind(f.store);
    vi.spyOn(f.store, 'listMemberships').mockImplementation(async (...args) => {
      const result = await membership(...args);
      if (authorized && stage === 'tail') f.run.id = 'changed';
      return result;
    });
    const reader = new evidenceOwner.SessionEvidenceReader({
      store: f.store,
      messages: f.messages,
      authorizeSources: async () => {
        authorized = true;
        if (stage === 'source') f.run.id = 'changed';
        return [true];
      }
    });
    await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).rejects.toThrow(
      'session_evidence_context_changed'
    );
  }
});

it('keeps the verified evidence separate from mutable callback arguments', async () => {
  const f = await evidenceFixture();
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
      Object.assign(run, { id: 'changed' });
      Object.assign(entries[0]!, { content: '{}' });
      expect(() =>
        evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!)
      ).toThrow();
      return [true];
    }
  });
  await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).resolves.toEqual(
    f.evidence
  );
  expect(f.run.id).toBe('current');
});

it('snapshots the current Run before a lineage lookup awaits its original trace', async () => {
  const f = await evidenceFixture();
  await f.store.foldItemEvent(f.scope, 'session', {
    ...f.fold,
    itemId: 'native-call:previous:receipt',
    throughSeq: 2
  });
  const authorizeSources = vi.fn(async () => [true]);
  f.getCall.mockImplementationOnce(async () => {
    await Promise.resolve();
    f.run.id = 'changed';
    return f.trace;
  });
  const reader = new evidenceOwner.SessionEvidenceReader({
    store: f.store,
    messages: f.messages,
    authorizeSources
  });
  await expect(
    reader.readDependency(f.run, { runId: 'previous', callId: 'receipt' })
  ).rejects.toThrow('session_evidence_context_changed');
  expect(authorizeSources).not.toHaveBeenCalled();
});

it.each(['node', 'portable'] as const)(
  'uses the installed %s comparison facility for every source check without retaining an allow result',
  async (host) => {
    const f = await evidenceFixture();
    const previous = requireDefaultAgentRuntimeDeepEqual();
    const compare = vi.fn(host === 'node' ? isDeepStrictEqual : jsonDomainDeepEqual);
    let saved: Scope | undefined;
    setDefaultAgentRuntimeDeepEqual({ deepStrictEqual: compare });
    try {
      const reader = new evidenceOwner.SessionEvidenceReader({
        store: f.store,
        messages: f.messages,
        authorizeSources: async (run, entries, _signal, _ancestry, scope) => {
          saved = scope;
          compare.mockClear();
          evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
          expect(compare).toHaveBeenCalled();
          const other = { ...structuredClone(entries[0]!), content: '{}' };
          await Promise.resolve();
          expect(() => evidenceOwner.assertSessionEvidenceSourceScope(scope, run, other)).toThrow(
            'session_evidence_source_scope_required'
          );
          evidenceOwner.assertSessionEvidenceSourceScope(scope, run, entries[0]!);
          return [true];
        }
      });
      await expect(reader.read(f.run, f.evidence.reference, f.evidence.digest)).resolves.toEqual(
        f.evidence
      );
      expect(() =>
        evidenceOwner.assertSessionEvidenceSourceScope(saved, f.run, f.evidence)
      ).toThrow('session_evidence_source_scope_required');
    } finally {
      setDefaultAgentRuntimeDeepEqual(previous);
    }
  }
);
