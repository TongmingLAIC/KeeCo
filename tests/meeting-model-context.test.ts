import { newEntityId } from '@keeco/ids';
import { expect, it, vi } from 'vitest';
import { filesNativeModelFixture } from './helpers/files-native-model.js';

it.each(['typed', 'historical', 'lookalike', 'damaged'] as const)(
  'checks %s meeting context at original SQLite native model dispatch',
  async (mode) => {
    const f = await filesNativeModelFixture('none', undefined, true, 'text', false, mode);
    try {
      if (mode === 'damaged') {
        await expect(f.validate(f.owner, f.invocation)).rejects.toThrow(
          'meeting_context_source_invalid'
        );
        return;
      }
      await f.validate(f.owner, f.invocation);
      if (mode === 'typed') {
        await f.host.runtime.context.meeting.update(
          f.owner,
          f.initial.sessionId,
          {
            expectedRevision: 0,
            through: 1,
            digest: {
              notes: [],
              overview: [],
              decisions: [],
              requirements: [],
              issues: [],
              risks: [],
              actions: [],
              questions: [],
              currentDiscussion: []
            }
          },
          { runId: newEntityId(), callId: 'original-meeting-update', modelId: 'protocol-only' }
        );
        await f.validate(f.owner, f.invocation);
        const captureId = (await f.host.runtime.context.meeting.get(f.owner, f.initial.sessionId))
          .meeting!.captureId!;
        await f.host.runtime.context.meeting.command(f.owner, f.initial.sessionId, {
          action: 'state',
          status: 'interrupted',
          durationMs: 2,
          interruption: { captureId, atMs: 2, reason: 'device' }
        });
        await f.validate(f.owner, f.invocation);
      }
      await f.meetingMode('deny');
      if (mode === 'lookalike')
        await expect(f.validate(f.owner, f.invocation)).resolves.toBeUndefined();
      else await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
      await f.meetingMode('allow');
      await f.validate(f.owner, f.invocation);
      await f.stop();
      await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    } finally {
      await f.cleanup();
    }
  },
  120_000
);

it('rechecks linked meeting audio permission for already admitted native model media', async () => {
  const f = await filesNativeModelFixture('original', undefined, true, 'audio', false, 'audio');
  try {
    await f.validate(f.owner, f.invocation);
    await f.meetingMode('deny');
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    await f.meetingMode('allow');
    await f.validate(f.owner, f.invocation);
  } finally {
    await f.cleanup();
  }
}, 120_000);

it('refuses meeting material revoked during the final original admission evidence read', async () => {
  const f = await filesNativeModelFixture('none', undefined, true, 'text', false, 'typed');
  const admission = f.host.runtime.context.personalLocalSessions.admission;
  const original = admission.getInput.bind(admission);
  let reads = 0;
  const read = vi.spyOn(admission, 'getInput').mockImplementation(async (...args) => {
    const value = await original(...args);
    if (++reads === 2) await f.meetingMode('deny');
    return value;
  });
  try {
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    expect(reads).toBeGreaterThanOrEqual(2);
    read.mockRestore();
    await f.meetingMode('allow');
    await f.validate(f.owner, f.invocation);
  } finally {
    read.mockRestore();
    await f.cleanup();
  }
}, 120_000);

it('keeps sealed meeting dependencies current after a real adopted native Session input', async () => {
  const f = await filesNativeModelFixture('adopted', undefined, true, 'text', false, 'typed');
  try {
    await f.validate(f.owner, f.invocation);
    expect(f.seen).toContain(f.adopted.inputId);
    await f.meetingMode('deny');
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    await f.meetingMode('allow');
    await f.validate(f.owner, f.invocation);
  } finally {
    await f.cleanup();
  }
}, 120_000);

it.each([false, true])(
  'refuses cached no-notice meeting audio (peer material=%s) revoked during the last original Run read',
  async (materialOnly) => {
    const f = await filesNativeModelFixture(
      'original',
      undefined,
      true,
      'audio',
      materialOnly,
      'audio'
    );
    const original = f.store.getRunInput.bind(f.store);
    let gets = 0;
    const get = vi.spyOn(f.store, 'getRunInput').mockImplementation(async (...args) => {
      gets++;
      return original(...args);
    });
    try {
      await f.validate(f.owner, f.invocation);
      expect(gets).toBeGreaterThan(0);
      const finalGet = gets;
      gets = 0;
      let release!: () => void, entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      get.mockImplementation(async (...args) => {
        const value = await original(...args);
        if (++gets === finalGet) {
          entered();
          await gate;
        }
        return value;
      });
      const validation = f.validate(f.owner, f.invocation);
      await waiting;
      await f.meetingMode('deny');
      release();
      await expect(validation).rejects.toThrow();
      get.mockRestore();
      await f.meetingMode('allow');
      await f.validate(f.owner, f.invocation);
    } finally {
      get.mockRestore();
      await f.cleanup();
    }
  },
  120_000
);

it.each(['application', 'membership', 'association'] as const)(
  'protects external cached audio against late %s changes without a meeting notice',
  async (change) => {
    const f = await filesNativeModelFixture(
      'original',
      undefined,
      true,
      'audio',
      false,
      'audio',
      'external'
    );
    const original = f.store.getRunInput.bind(f.store);
    let reads = 0;
    const spy = vi.spyOn(f.store, 'getRunInput').mockImplementation(async (...args) => {
      reads++;
      return original(...args);
    });
    let release = () => {};
    try {
      expect(f.audioLinks[0]!.sessionId).not.toBe(f.initial.sessionId);
      await f.validate(f.owner, f.invocation);
      expect(reads).toBeGreaterThan(0);
      const last = reads;
      reads = 0;
      let entered!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const waiting = new Promise<void>((resolve) => {
        entered = resolve;
      });
      spy.mockImplementation(async (...args) => {
        const value = await original(...args);
        if (++reads === last) {
          entered();
          await gate;
        }
        return value;
      });
      const validation = f.validate(f.owner, f.invocation);
      await waiting;
      if (change === 'application') await f.meetingMode('deny');
      else if (change === 'membership')
        await f.db.query(
          "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
          [f.audioLinks[0]!.sessionId, f.owner.userId]
        );
      else await f.addAudioSource(f.audioLinks[0]!.attachmentId);
      release();
      await expect(validation).rejects.toThrow();
      spy.mockRestore();
      if (change === 'application') await f.meetingMode('allow');
      if (change === 'membership')
        await f.db.query(
          "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
          [f.audioLinks[0]!.sessionId, f.owner.userId]
        );
      await f.validate(f.owner, f.invocation);
    } finally {
      release();
      spy.mockRestore();
      await f.cleanup();
    }
  },
  120_000
);

it('keeps the earlier audio source guarded while the later dependency metadata awaits', async () => {
  const f = await filesNativeModelFixture(
    'both',
    undefined,
    true,
    'audio',
    false,
    'audio',
    'multiple'
  );
  const original = f.attachmentsOwner.metadata.bind(f.attachmentsOwner);
  const [earlier, later] = f.audioLinks;
  let reads = 0;
  const spy = vi.spyOn(f.attachmentsOwner, 'metadata').mockImplementation(async (...args) => {
    if (args[1] === later!.attachmentId) reads++;
    return original(...args);
  });
  let release = () => {};
  try {
    await f.validate(f.owner, f.invocation);
    expect(reads).toBeGreaterThan(0);
    const last = reads;
    reads = 0;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    spy.mockImplementation(async (...args) => {
      const result = await original(...args);
      if (args[1] === later!.attachmentId && ++reads === last) {
        entered();
        await gate;
      }
      return result;
    });
    const validation = f.validate(f.owner, f.invocation);
    await waiting;
    await f.db.query(
      "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
      [earlier!.sessionId, f.owner.userId]
    );
    release();
    await expect(validation).rejects.toThrow();
    spy.mockRestore();
    await f.db.query(
      "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
      [earlier!.sessionId, f.owner.userId]
    );
    await f.validate(f.owner, f.invocation);
  } finally {
    release();
    spy.mockRestore();
    await f.cleanup();
  }
}, 120_000);

it('retains source membership through the original application final database fence', async () => {
  const f = await filesNativeModelFixture(
    'original',
    undefined,
    true,
    'audio',
    false,
    'audio',
    'external'
  );
  const original = f.db.query.bind(f.db);
  let reads = 0;
  const spy = vi.spyOn(f.db, 'query').mockImplementation(async (...args) => {
    if (args[0] === 'SELECT 1') reads++;
    return original(...args);
  });
  let release = () => {};
  try {
    await f.validate(f.owner, f.invocation);
    expect(reads).toBeGreaterThan(0);
    const last = reads;
    reads = 0;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    spy.mockImplementation(async (...args) => {
      if (args[0] === 'SELECT 1' && ++reads === last) {
        entered();
        await gate;
      }
      return original(...args);
    });
    const validation = f.validate(f.owner, f.invocation);
    await waiting;
    await original(
      "UPDATE session_memberships SET status='removed' WHERE session_id=? AND principal_id=?",
      [f.audioLinks[0]!.sessionId, f.owner.userId]
    );
    release();
    await expect(validation).rejects.toThrow();
    spy.mockRestore();
    await original(
      "UPDATE session_memberships SET status='active' WHERE session_id=? AND principal_id=?",
      [f.audioLinks[0]!.sessionId, f.owner.userId]
    );
    await f.validate(f.owner, f.invocation);
  } finally {
    release();
    spy.mockRestore();
    await f.cleanup();
  }
}, 120_000);

it('keeps ordinary admitted audio independent of meeting permission', async () => {
  const f = await filesNativeModelFixture('original', undefined, true, 'audio');
  try {
    await f.meetingMode('deny');
    await f.validate(f.owner, f.invocation);
  } finally {
    await f.cleanup();
  }
}, 120_000);

it('checks original publication aliases when cached admission uses the canonical artifact ID', async () => {
  const f = await filesNativeModelFixture('original', undefined, true, 'audio');
  try {
    const id = f.initial.prepared!.contentParts.flatMap((part) =>
      'source' in part && part.source?.kind === 'attachment' ? [part.source.attachmentId] : []
    )[0]!;
    const record = (
      await f.db.query(
        'SELECT id,idempotency_key FROM artifacts WHERE tenant_id=? AND (id=? OR idempotency_key=?)',
        [f.owner.tenantId, id, `document-host:${f.owner.userId}:${id}`]
      )
    ).rows[0]!;
    // The original owner retains both its upload key and canonical Artifact identity.
    const alias = String(record.idempotency_key).split(':').at(-1)!;
    expect(record.id).not.toBe(alias);
    await f.addAudioSource(id === alias ? String(record.id) : alias);
    await f.validate(f.owner, f.invocation);
    await f.meetingMode('deny');
    await expect(f.validate(f.owner, f.invocation)).rejects.toThrow();
    await f.meetingMode('allow');
    await f.validate(f.owner, f.invocation);
  } finally {
    await f.cleanup();
  }
}, 120_000);

it('retains original files permission through the last meeting dependency fence', async () => {
  const f = await filesNativeModelFixture(
    'original',
    undefined,
    true,
    'audio',
    false,
    'audio',
    'external'
  );
  const original = f.db.query.bind(f.db);
  let reads = 0;
  const spy = vi.spyOn(f.db, 'query').mockImplementation(async (...args) => {
    if (args[0] === 'SELECT 1') reads++;
    return original(...args);
  });
  let release = () => {};
  try {
    await f.validate(f.owner, f.invocation);
    expect(reads).toBeGreaterThan(0);
    const last = reads;
    reads = 0;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    spy.mockImplementation(async (...args) => {
      if (args[0] === 'SELECT 1' && ++reads === last) {
        entered();
        await gate;
      }
      return original(...args);
    });
    const validation = f.validate(f.owner, f.invocation);
    await waiting;
    await f.deny();
    release();
    await expect(validation).rejects.toThrow();
    spy.mockRestore();
    await f.restoreFiles();
    await f.validate(f.owner, f.invocation);
  } finally {
    release();
    spy.mockRestore();
    await f.cleanup();
  }
}, 120_000);

it('retains original documents permission through the last meeting dependency fence', async () => {
  const f = await filesNativeModelFixture('original', undefined, true, 'docx');
  const original = f.db.query.bind(f.db);
  let reads = 0;
  const spy = vi.spyOn(f.db, 'query').mockImplementation(async (...args) => {
    if (args[0] === 'SELECT 1') reads++;
    return original(...args);
  });
  let release = () => {};
  try {
    await f.validate(f.owner, f.invocation);
    expect(reads).toBeGreaterThan(0);
    const last = reads;
    reads = 0;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    spy.mockImplementation(async (...args) => {
      if (args[0] === 'SELECT 1' && ++reads === last) {
        entered();
        await gate;
      }
      return original(...args);
    });
    const validation = f.validate(f.owner, f.invocation);
    await waiting;
    await f.denyDocuments();
    release();
    await expect(validation).rejects.toThrow();
    spy.mockRestore();
    await f.restoreDocuments();
    await f.validate(f.owner, f.invocation);
  } finally {
    release();
    spy.mockRestore();
    await f.cleanup();
  }
}, 120_000);
