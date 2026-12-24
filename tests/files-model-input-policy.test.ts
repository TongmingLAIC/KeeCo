import { canonicalJson } from '@keeco/session';
import {
  peerMaterialProvenance,
  peerMaterialSeparator
} from '../apps/api/src/local-peer-material-provenance.js';
import {
  graphModelFence,
  GRAPH_DRIVER_VERSION,
  type GraphDriverState
} from '@keeco/agent-runtime/graph';
import { expect, it, vi } from 'vitest';
import { isDriverState, initialDriverState } from '@keeco/agent-runtime';
import type { RunRecord, ModelGenerateRequest, CallRecord } from '@keeco/agent-runtime';
import { createLocalFileModelInputValidator } from '../apps/api/src/local-file-model-input.js';
const actor = { tenantId: 'tenant', userId: 'owner' };
function fixture(
  documents = false,
  materialOrder = false,
  hooks: Partial<Parameters<typeof createLocalFileModelInputValidator>[0]> = {}
) {
  const invocation = {
    runId: 'run',
    callId: 'model-call',
    attemptId: 'attempt',
    generation: 1,
    bindingDigest: 'binding',
    principal: { tenantId: 'tenant', subjectId: 'owner' }
  } as ModelGenerateRequest['invocation'];
  const run = {
    id: 'run',
    tenantId: 'tenant',
    binding: { closureDigest: 'binding' },
    status: 'running',
    barrier: { active: false },
    leaseGeneration: 1,
    input: {
      principal: { subject: { id: 'owner' } },
      sessionContext: { sessionId: 'session', sections: [{ inputId: 'admitted' }] }
    }
  } as unknown as RunRecord;
  const getInput = vi.fn(async (_run: RunRecord, id: string) => ({
    id,
    inputSeq: 1,
    attachmentVersionIds: id === 'admitted' ? ['original-version'] : ['later-secret']
  }));
  let allowed = true;
  let documentsAllowed = true;
  let during: (() => void) | undefined;
  const input = vi.fn();
  const withInput = async <T>(
    _actor: typeof actor,
    validate: () => Promise<void>,
    action: () => Promise<T>
  ) => {
    input();
    await validate();
    if (!allowed) throw new Error('file_read_denied');
    during?.();
    const result = await action();
    await validate();
    if (!allowed) throw new Error('file_read_denied');
    return result;
  };
  const isDispatchCurrent = vi.fn(async () => true);
  let calls: CallRecord[] = [];
  const validate = createLocalFileModelInputValidator({
    store: () =>
      ({
        getRun: async () => run,
        listCalls: async () => calls,
        isDispatchCurrent,
        revalidateSessionRun: async () => ({ ok: true })
      }) as never,
    owner: async () => {},
    getInput,
    input: withInput,
    materialOrder: async () => (materialOrder ? 'peer:empty' : null),
    ...(documents
      ? {
          document: async <T>(
            _actor: typeof actor,
            _operation: string,
            check: () => Promise<void>,
            work: () => Promise<T>
          ) => {
            await check();
            if (!documentsAllowed) throw new Error('documents_read_denied');
            return work();
          },
          metadata: async (_actor: typeof actor, id: string) => ({
            id,
            artifactId: id,
            digest: `sha256:${'a'.repeat(64)}`,
            mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
          })
        }
      : {}),
    ...hooks
  });
  return {
    validate,
    denyDocuments: () => {
      documentsAllowed = false;
    },
    invocation,
    run,
    getInput,
    input,
    isDispatchCurrent,
    setCalls: (value: CallRecord[]) => {
      calls = value;
    },
    deny: () => {
      allowed = false;
    },
    during: (fn: () => void) => {
      during = fn;
    }
  };
}
it('validates session access through awaited attachment finalizers without covering model execution', async () => {
  let denied = false;
  let checked = 0;
  const f = fixture(false, false, {
    session: async (_run, task) => {
      checked++;
      if (denied) throw new Error('session_read_denied');
      const result = await task();
      if (denied) throw new Error('session_read_denied');
      return result;
    },
    attachments: async (_actor, _ids, action) => {
      const result = await action();
      denied = true;
      return result;
    }
  });
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('session_read_denied');
  expect(checked).toBe(1);
});
it('checks the session policy for a proven run even with no material or context sections', async () => {
  const f = fixture(false, false, {
    session: async () => {
      throw new Error('session_send_denied');
    }
  });
  delete f.run.input.sessionContext;
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('session_send_denied');
});
it('rechecks read permission for already extracted text, only from admitted input IDs', async () => {
  const f = fixture();
  await f.validate(actor, f.invocation);
  expect(f.input).toHaveBeenCalledOnce();
  expect(f.getInput.mock.calls.every((call) => call[1] === 'admitted')).toBe(true);
  f.deny();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_read_denied');
});
it('does not inspect later or hidden attachment inputs when the admitted context has none', async () => {
  const f = fixture();
  f.run.input.sessionContext!.sections = [];
  f.deny();
  await expect(f.validate(actor, f.invocation)).resolves.toBeUndefined();
  expect(f.getInput).not.toHaveBeenCalled();
  expect(f.input).not.toHaveBeenCalled();
});
it('rechecks dispatch and immutable versions around the input policy fence', async () => {
  const f = fixture();
  f.during(() => {
    f.run.barrier.active = true;
  });
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
  const other = fixture();
  other.during(() => {
    other.getInput.mockResolvedValue({
      id: 'admitted',
      inputSeq: 1,
      attachmentVersionIds: ['changed']
    });
  });
  await expect(other.validate(actor, other.invocation)).rejects.toThrow('file_model_input_changed');
});
it('rejects mismatched invocation and refuses context-pack downgrade to ad-hoc', async () => {
  const f = fixture();
  await expect(f.validate({ ...actor, userId: 'other' }, f.invocation)).rejects.toThrow(
    'file_model_dispatch_invalid'
  );
  await expect(
    f.validate(actor, undefined, { contextPack: {} } as ModelGenerateRequest)
  ).rejects.toThrow('file_model_invocation_required');
  expect(f.input).not.toHaveBeenCalled();
});

it('includes adopted steer text and excludes merely pending supplements', async () => {
  const f = fixture();
  f.run.input.sessionContext!.sections = [];
  f.run.driverState = {
    ...initialDriverState('input'),
    adoptedSteers: [],
    pendingSteers: [{ inputId: 'pending', text: 'later' }]
  };
  f.deny();
  await expect(f.validate(actor, f.invocation)).resolves.toBeUndefined();
  expect(f.getInput).not.toHaveBeenCalled();
  if (!isDriverState(f.run.driverState)) throw new Error('invalid driver fixture');
  f.run.driverState.adoptedSteers = [
    { inputId: 'adopted', text: 'already extracted attachment text' }
  ];
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_read_denied');
  expect(f.getInput.mock.calls.every((call) => call[1] === 'adopted')).toBe(true);
});
it('rejects concurrent adoption rather than widening the accepted input set', async () => {
  const f = fixture();
  f.run.driverState = {
    ...initialDriverState('input'),
    adoptedSteers: []
  };
  f.during(() => {
    if (!isDriverState(f.run.driverState)) throw new Error('invalid driver fixture');
    f.run.driverState.adoptedSteers!.push({
      inputId: 'new',
      text: 'late'
    });
  });
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_model_input_changed');
});
it('uses the sealed ledger graph branch, including historical ready=undefined, and excludes pending and other branches', async () => {
  const f = fixture();
  f.run.input.sessionContext!.sections = [];
  const state: GraphDriverState = {
    transitions: 0,
    ready: [],
    frames: [],
    settled: [],
    failures: [],
    output: null,
    version: GRAPH_DRIVER_VERSION,
    runId: 'run',
    generation: 1,
    status: 'running',
    planDigest: 'plan',
    pending: [
      {
        key: 'branch-a',
        attempt: 1,
        input: { kind: 'null' },
        token: {
          nodeId: 'a',
          path: [],
          input: { kind: 'null' },
          outputs: [],
          locals: [],
          frames: []
        }
      }
    ],
    steers: [
      { inputId: 'graph-adopted', text: 'extracted', requestKey: 'branch-a' },
      { inputId: 'graph-pending', text: 'pending', requestKey: 'branch-a', ready: false },
      { inputId: 'other-branch', text: 'other', requestKey: 'branch-b', ready: true }
    ]
  };
  f.run.driverState = state;
  const call = {
    id: 'model-call',
    runId: 'run',
    kind: 'model',
    idempotencyKey: 'branch-a',
    input: {
      graphRequest: {
        version: GRAPH_DRIVER_VERSION,
        key: 'branch-a',
        planDigest: 'plan',
        attempt: 1,
        nodeId: 'a',
        path: []
      },
      graphContextFence: graphModelFence(state, 'branch-a')
    }
  } as unknown as CallRecord;
  f.setCalls([call]);
  await f.validate(actor, f.invocation);
  expect(f.getInput.mock.calls.every((call) => call[1] === 'graph-adopted')).toBe(true);
  f.deny();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_read_denied');
  const other = fixture();
  other.run.input.sessionContext!.sections = [];
  other.run.driverState = {
    ...state,
    steers: state.steers!.filter((entry) => entry.inputId !== 'graph-adopted')
  };
  other.setCalls([
    {
      ...call,
      input: {
        ...call.input,
        graphContextFence: graphModelFence(other.run.driverState as GraphDriverState, 'branch-a')
      }
    }
  ]);
  other.deny();
  await other.validate(actor, other.invocation);
  expect(other.input).not.toHaveBeenCalled();
  state.steers!.push({
    inputId: 'changed',
    text: 'new adopted',
    requestKey: 'branch-a',
    ready: true
  });
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_model_graph_input_changed');
});

const parsedPart = (id: string) => ({
  type: 'text' as const,
  text: 'parsed structured content',
  source: {
    kind: 'attachment' as const,
    attachmentId: id,
    digest: `sha256:${'a'.repeat(64)}`,
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    processing: 'document-parse-v1' as const
  }
});
it('accepts current original media only for the admitted attachment and rechecks its live bytes', async () => {
  const id = 'original-version';
  const digest = (key: string) => 'sha256:' + key.repeat(64);
  const source = {
    kind: 'attachment' as const,
    attachmentId: id,
    mediaType: 'image/png',
    digest: digest('a')
  };
  let current = digest('b');
  let original = true;
  const f = fixture(true, false, {
    metadataMany: async () => [
      {
        id,
        artifactId: id,
        mediaType: source.mediaType,
        digest: current,
        ...(original ? { originalFile: true as const } : {})
      }
    ]
  });
  f.run.input.sessionContext!.sections[0]!.contentParts = [{ type: 'image', source }];
  await f.validate(actor, f.invocation);
  await f.validate.media(actor, f.invocation, source);
  await f.validate.media(actor, f.invocation, { ...source, digest: current });
  await expect(
    f.validate.media(actor, f.invocation, { ...source, digest: digest('c') })
  ).rejects.toThrow('provenance_invalid');
  await expect(
    f.validate.media(actor, f.invocation, { ...source, attachmentId: 'other' })
  ).rejects.toThrow('provenance_invalid');
  original = false;
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
  original = true;
  f.during(() => {
    current = digest('c');
  });
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_model_input_changed');
});

it.each(['plain-text-v1', 'document-parse-v1'] as const)(
  'keeps prepared %s content pinned to the original bytes used to produce it',
  async (processing) => {
    const id = 'original-version';
    const part = parsedPart(id);
    const mediaType = processing === 'plain-text-v1' ? 'text/plain' : part.source.mediaType;
    let digest = part.source.digest;
    const f = fixture(true, false, {
      metadataMany: async () => [
        { id, artifactId: id, mediaType, digest, originalFile: true as const }
      ]
    });
    f.run.input.sessionContext!.sections[0]!.contentParts = [
      { ...part, source: { ...part.source, mediaType, processing } }
    ];
    await f.validate(actor, f.invocation);
    digest = 'sha256:' + 'b'.repeat(64);
    await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
  }
);

it('reuses parsed evidence for the same immutable attachment referenced by two admitted inputs', async () => {
  const f = fixture(true);
  f.getInput.mockImplementation(async (_run, id) => ({
    id,
    inputSeq: id === 'admitted' ? 1 : 2,
    attachmentVersionIds: ['original-version']
  }));
  f.run.input.sessionContext!.sections = [
    {
      role: 'input',
      text: 'First reference',
      inputId: 'admitted',
      contentParts: [parsedPart('original-version')]
    },
    { role: 'input', text: 'Repeated reference', inputId: 'repeated' }
  ];
  await expect(f.validate(actor, f.invocation)).resolves.toBeUndefined();
  f.denyDocuments();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('documents_read_denied');
});

it.each(['different-version', 'unadmitted-source', 'forged-digest'] as const)(
  'does not fill missing attachment evidence from %s',
  async (variant) => {
    const f = fixture(true);
    f.getInput.mockImplementation(async (_run, id) => ({
      id,
      inputSeq: id === 'admitted' ? 1 : 2,
      attachmentVersionIds:
        id === 'admitted' || variant !== 'different-version'
          ? ['original-version']
          : ['other-version']
    }));
    const part = parsedPart('original-version');
    if (variant === 'forged-digest') part.source.digest = `sha256:${'b'.repeat(64)}`;
    f.run.input.sessionContext!.sections = [
      {
        role: 'input',
        text: 'Candidate reference',
        inputId: variant === 'unadmitted-source' ? null : 'admitted',
        contentParts: [part]
      },
      { role: 'input', text: 'Repeated reference', inputId: 'repeated' }
    ];
    await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_');
  }
);

it('intersects documents on legacy initial/adopted parsed cache and rejects missing historical evidence', async () => {
  const f = fixture(true);
  f.run.input.sessionContext!.sections[0]!.contentParts = [parsedPart('original-version')];
  await f.validate(actor, f.invocation);
  f.denyDocuments();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('documents_read_denied');
  f.run.input.sessionContext!.sections = [];
  f.run.driverState = {
    ...initialDriverState('input'),
    adoptedSteers: [{ inputId: 'adopted', text: 'parsed', parts: [parsedPart('later-secret')] }]
  };
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('documents_read_denied');
  f.run.driverState = {
    ...initialDriverState('input'),
    adoptedSteers: [{ inputId: 'adopted', text: 'parsed' }]
  };
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_unavailable');
});
it('intersects documents at the original graph branch without admitting unrelated cache', async () => {
  const f = fixture(true);
  f.run.input.sessionContext!.sections = [];
  const state: GraphDriverState = {
    transitions: 0,
    ready: [],
    frames: [],
    settled: [],
    failures: [],
    output: null,
    version: GRAPH_DRIVER_VERSION,
    runId: 'run',
    generation: 1,
    status: 'running',
    planDigest: 'plan',
    pending: [
      {
        key: 'branch-a',
        attempt: 1,
        input: { kind: 'null' },
        token: {
          nodeId: 'a',
          path: [],
          input: { kind: 'null' },
          outputs: [],
          locals: [],
          frames: []
        }
      }
    ],
    steers: [
      {
        inputId: 'adopted',
        text: 'parsed',
        parts: [parsedPart('later-secret')],
        requestKey: 'branch-a'
      },
      { inputId: 'other', text: 'missing proof', requestKey: 'branch-b' }
    ]
  };
  f.run.driverState = state;
  f.setCalls([
    {
      id: 'model-call',
      runId: 'run',
      kind: 'model',
      idempotencyKey: 'branch-a',
      input: {
        graphRequest: {
          version: GRAPH_DRIVER_VERSION,
          key: 'branch-a',
          planDigest: 'plan',
          attempt: 1,
          nodeId: 'a',
          path: []
        },
        graphContextFence: graphModelFence(state, 'branch-a')
      }
    } as unknown as CallRecord
  ]);
  await f.validate(actor, f.invocation);
  f.denyDocuments();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('documents_read_denied');
  expect(f.getInput.mock.calls.every((call) => call[1] === 'adopted')).toBe(true);
});
it('does not infer material admission from arbitrary prompt text or source-less parts', async () => {
  const f = fixture(true);
  delete f.run.input.sessionContext;
  f.run.input.prompt = 'Task context: ordinary chat';
  f.denyDocuments();
  await f.validate(actor, f.invocation);
  f.run.input.materialParts = [{ type: 'text', text: 'unproved structured cache' }];
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('material_admission_required');
});

it('does not require files or documents for an admitted peer Run without material content', async () => {
  const f = fixture(true, true);
  delete f.run.input.sessionContext;
  const envelope = canonicalJson({
    context: { value: 'ordinary delegated context' },
    materials: []
  });
  f.run.input.prompt = 'plain request' + peerMaterialSeparator + envelope;
  f.run.input.materialProvenance = peerMaterialProvenance('peer:empty', envelope, []);
  f.deny();
  f.denyDocuments();
  await f.validate(actor, f.invocation);
  expect(f.input).not.toHaveBeenCalled();
});

it('retains historical parsed source evidence and refuses forged source metadata', async () => {
  const f = fixture(true);
  const { processing: _processing, ...historical } = parsedPart('original-version').source;
  f.run.input.sessionContext!.sections[0]!.contentParts = [
    { type: 'text', text: 'parsed', source: historical }
  ];
  await f.validate(actor, f.invocation);
  f.denyDocuments();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('documents_read_denied');
  for (const source of [
    { ...historical, processing: 'plain-text-v1' as const },
    { ...historical, digest: `sha256:${'b'.repeat(64)}` },
    { ...historical, attachmentId: 'other' }
  ]) {
    f.run.input.sessionContext!.sections[0]!.contentParts = [
      { type: 'text', text: 'parsed', source }
    ];
    await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
  }
});

it('bounds source reads across nested authority checks and rechecks after their finalizers', async () => {
  let reads = 0;
  let changed = false;
  let changeOnFinalize = false;
  const f = fixture(true, false, {
    metadata: async (_actor, id) => {
      reads++;
      return {
        id,
        artifactId: id,
        digest: `sha256:${(changed ? 'b' : 'a').repeat(64)}`,
        mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      };
    },
    input: async (_actor, check, action) => {
      await check();
      await check();
      const value = await action();
      await check();
      return value;
    },
    document: async (_actor, _operation, check, action) => {
      await check();
      await check();
      const value = await action();
      await check();
      return value;
    },
    attachments: async (_actor, _ids, action) => {
      const value = await action();
      if (changeOnFinalize) changed = true;
      return value;
    }
  });
  f.run.input.sessionContext!.sections[0]!.contentParts = [parsedPart('original-version')];
  await f.validate(actor, f.invocation);
  expect(reads).toBeLessThanOrEqual(2);
  changeOnFinalize = true;
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
});

it.each(['file', 'document', 'attachment'] as const)(
  'refuses a source changed in the %s authority finalizer',
  async (phase) => {
    let changed = false;
    const scope = async <T>(name: string, check: () => Promise<void>, action: () => Promise<T>) => {
      await check();
      const result = await action();
      if (phase === name) changed = true;
      await check();
      return result;
    };
    const f = fixture(true, false, {
      input: (_actor, check, action) => scope('file', check, action),
      document: (_actor, _operation, check, action) => scope('document', check, action),
      attachments: (_actor, _ids, action) => scope('attachment', async () => {}, action),
      metadata: async (_actor, id) => ({
        id,
        artifactId: id,
        digest: `sha256:${(changed ? 'b' : 'a').repeat(64)}`,
        mediaType: parsedPart(id).source.mediaType
      })
    });
    f.run.input.sessionContext!.sections[0]!.contentParts = [parsedPart('original-version')];
    await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
  }
);

it('skips empty metadata batches but checks text-only inputs again after finalizers', async () => {
  const many = vi.fn(async () => []);
  let changed = false;
  const f = fixture(true, false, {
    metadataMany: many,
    attachments: async (_actor, _ids, action) => {
      const result = await action();
      if (changed) f.run.barrier.active = true;
      return result;
    }
  });
  f.getInput.mockResolvedValue({ id: 'admitted', inputSeq: 1, attachmentVersionIds: [] });
  await f.validate(actor, f.invocation);
  changed = true;
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('file_model_dispatch_invalid');
  expect(many).not.toHaveBeenCalled();
});

it('reads admitted attachment metadata in fresh complete batches without per-file policy reentry', async () => {
  const ids = ['original-version', 'second', 'third', 'fourth'];
  const one = vi.fn(async () => {
    throw new Error('per_file_policy_reentry');
  });
  let denied = false;
  const many = vi.fn(
    async (_actor: typeof actor, requested: readonly string[], check: () => Promise<void>) => {
      await check();
      if (denied) throw new Error('batch_revoked');
      return requested.map((id) => ({
        id,
        artifactId: id,
        digest: `sha256:${'a'.repeat(64)}`,
        mediaType: parsedPart(id).source.mediaType
      }));
    }
  );
  const f = fixture(true, false, { metadata: one, metadataMany: many });
  f.getInput.mockResolvedValue({ id: 'admitted', inputSeq: 1, attachmentVersionIds: ids });
  f.run.input.sessionContext!.sections[0]!.contentParts = ids.map(parsedPart);
  await expect(f.validate(actor, f.invocation)).resolves.toBeUndefined();
  expect(one).not.toHaveBeenCalled();
  expect(many.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(many.mock.calls.every((call) => JSON.stringify(call[1]) === JSON.stringify(ids))).toBe(
    true
  );
  const previous = many.mock.calls.length;
  denied = true;
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('batch_revoked');
  expect(many.mock.calls.length).toBeGreaterThan(previous);
});

it.each(['missing', 'duplicate', 'extra'] as const)(
  'rejects a %s metadata batch instead of falling back to individual reads',
  async (kind) => {
    const metadata = {
      id: 'original-version',
      artifactId: 'original-version',
      digest: `sha256:${'a'.repeat(64)}`,
      mediaType: parsedPart('original-version').source.mediaType
    };
    const f = fixture(true, false, {
      metadataMany: async () =>
        kind === 'missing'
          ? []
          : kind === 'duplicate'
            ? [metadata, metadata]
            : [metadata, { ...metadata, id: 'unadmitted' }]
    });
    f.run.input.sessionContext!.sections[0]!.contentParts = [parsedPart('original-version')];
    await expect(f.validate(actor, f.invocation)).rejects.toThrow(
      'file_model_attachment_provenance_invalid'
    );
  }
);

it('checks only the requested admitted media while the complete dispatch still checks every input', async () => {
  const ids = ['original-version', 'second', 'third', 'fourth'];
  const many = vi.fn(async (_actor: typeof actor, requested: readonly string[]) =>
    requested.map((id) => ({
      id,
      artifactId: id,
      digest: `sha256:${'a'.repeat(64)}`,
      mediaType: parsedPart(id).source.mediaType
    }))
  );
  const f = fixture(true, false, { metadataMany: many });
  f.getInput.mockResolvedValue({ id: 'admitted', inputSeq: 1, attachmentVersionIds: ids });
  f.run.input.sessionContext!.sections[0]!.contentParts = ids.map(parsedPart);
  await f.validate.media(actor, f.invocation, parsedPart('second').source);
  expect(many.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(many.mock.calls.every((call) => JSON.stringify(call[1]) === '["second"]')).toBe(true);
  many.mockClear();
  await f.validate(actor, f.invocation);
  expect(many.mock.calls.every((call) => JSON.stringify(call[1]) === JSON.stringify(ids))).toBe(
    true
  );
  const changedPart = parsedPart('fourth');
  changedPart.source.digest = `sha256:${'b'.repeat(64)}`;
  f.run.input.sessionContext!.sections[0]!.contentParts = [
    ...ids.slice(0, 3).map(parsedPart),
    changedPart
  ];
  await expect(
    f.validate.media(actor, f.invocation, parsedPart('second').source)
  ).resolves.toBeUndefined();
  await expect(f.validate(actor, f.invocation)).rejects.toThrow('provenance_invalid');
  f.run.input.sessionContext!.sections[0]!.contentParts = ids.map(parsedPart);
  await expect(f.validate.media(actor, undefined, parsedPart('second').source)).rejects.toThrow(
    'file_model_invocation_required'
  );
  await expect(
    f.validate.media(actor, f.invocation, parsedPart('unadmitted').source)
  ).rejects.toThrow();
  await expect(
    f.validate.media(actor, f.invocation, {
      ...parsedPart('second').source,
      digest: `sha256:${'b'.repeat(64)}`
    })
  ).rejects.toThrow();
  f.denyDocuments();
  await expect(f.validate.media(actor, f.invocation, parsedPart('second').source)).rejects.toThrow(
    'documents_read_denied'
  );
});

it('rechecks selected media after source finalizers and rejects a stopped original dispatch', async () => {
  let stopped = false;
  const f = fixture(true, false, {
    attachments: async (_actor, _ids, action) => {
      const value = await action();
      stopped = true;
      return value;
    }
  });
  f.isDispatchCurrent.mockImplementation(async () => !stopped);
  f.run.input.sessionContext!.sections[0]!.contentParts = [parsedPart('original-version')];
  await expect(
    f.validate.media(actor, f.invocation, parsedPart('original-version').source)
  ).rejects.toThrow('file_model_dispatch_invalid');
});

it('binds a requested peer media digest to the original admitted material evidence', async () => {
  const source = {
    kind: 'attachment' as const,
    attachmentId: 'peer-file',
    mediaType: 'text/plain',
    digest: `sha256:${'a'.repeat(64)}`
  };
  const f = fixture(true, true, {
    metadata: async (_actor, id) => ({
      id,
      artifactId: id,
      digest: source.digest,
      mediaType: source.mediaType
    })
  });
  delete f.run.input.sessionContext;
  const envelope = canonicalJson({
    materials: [
      {
        attachmentId: source.attachmentId,
        digest: source.digest,
        contentDigest: source.digest,
        content: 'trusted material'
      }
    ]
  });
  f.run.input.prompt = 'request' + peerMaterialSeparator + envelope;
  await f.validate.media(actor, f.invocation, source);
  await expect(
    f.validate.media(actor, f.invocation, { ...source, digest: `sha256:${'b'.repeat(64)}` })
  ).rejects.toThrow('provenance_invalid');
});

it('refuses selected media when the host has no attachment provenance ports', async () => {
  const f = fixture();
  await expect(
    f.validate.media(actor, f.invocation, parsedPart('original-version').source)
  ).rejects.toThrow('file_model_attachment_provenance_unavailable');
});
