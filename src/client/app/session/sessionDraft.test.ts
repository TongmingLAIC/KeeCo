/**
 * Session draft persistence — per-user/session partitioning, best-effort
 * degradation. jsdom localStorage; no React.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySessionRecoveryDraft,
  clearAllSessionDrafts,
  clearSessionDraft,
  loadSessionDraft,
  sessionComposerStorage,
  saveSessionDraft,
  loadSessionReferences,
  saveSessionReferences,
  loadSessionCapabilities,
  saveSessionCapabilities,
  loadSessionAttachmentRefs,
  saveSessionAttachmentRefs
} from './sessionDraft';
import { loadSessionSkillSelections, saveSessionSkillSelections } from './sessionDraft';

beforeEach(() => {
  window.localStorage.clear();
});

it('keeps a plugin draft scoped to the owner and session until the draft is cleared', () => {
  const draft = { pluginId: 'example', value: { key: 'draft-key', title: '报告' } };
  const store = sessionComposerStorage('user-a', 'new');
  store.write(draft);
  expect(store.read()).toEqual(draft);
  expect(sessionComposerStorage('user-a', 'session:another').read()).toBeUndefined();
  expect(sessionComposerStorage('user-b', 'new').read()).toBeUndefined();
  clearAllSessionDrafts('user-a');
  expect(store.read()).toBeUndefined();
});

it.each([undefined, '019f0000-0000-7000-8000-000000000004'])(
  'keeps the original store installation across skill draft restore (%s)',
  (storeInstallationRevisionId) => {
    const skill = {
      skillId: '019f0000-0000-7000-8000-000000000001',
      revisionId: '019f0000-0000-7000-8000-000000000002',
      storeInstallationId: '019f0000-0000-7000-8000-000000000003',
      ...(storeInstallationRevisionId ? { storeInstallationRevisionId } : {})
    };
    saveSessionSkillSelections('user-a', 'new', [skill]);
    expect(loadSessionSkillSelections('user-a', 'new')).toEqual([skill]);
    expect(loadSessionSkillSelections('user-b', 'new')).toEqual([]);
  }
);

describe('session draft storage', () => {
  it('round-trips text per user and scope', () => {
    saveSessionDraft('user-a', 'new', '未发送的新会话草稿');
    saveSessionDraft('user-a', 'session:s1', '会话 1 的草稿');
    saveSessionDraft('user-b', 'new', '另一个用户的草稿');
    expect(loadSessionDraft('user-a', 'new')).toBe('未发送的新会话草稿');
    expect(loadSessionDraft('user-a', 'session:s1')).toBe('会话 1 的草稿');
    expect(loadSessionDraft('user-a', 'session:s2')).toBe('');
    // Never crosses users.
    expect(loadSessionDraft('user-b', 'new')).toBe('另一个用户的草稿');
  });

  it('clears on empty save and via clearSessionDraft', () => {
    saveSessionDraft('user-a', 'new', '文本');
    saveSessionDraft('user-a', 'new', '');
    expect(loadSessionDraft('user-a', 'new')).toBe('');
    saveSessionDraft('user-a', 'session:s1', '文本');
    clearSessionDraft('user-a', 'session:s1');
    expect(loadSessionDraft('user-a', 'session:s1')).toBe('');
  });

  it("drops only the signing-out user's drafts", () => {
    saveSessionDraft('user-a', 'new', 'a-new');
    saveSessionDraft('user-a', 'session:s1', 'a-s1');
    saveSessionDraft('user-b', 'new', 'b-new');
    clearAllSessionDrafts('user-a');
    expect(loadSessionDraft('user-a', 'new')).toBe('');
    expect(loadSessionDraft('user-a', 'session:s1')).toBe('');
    expect(loadSessionDraft('user-b', 'new')).toBe('b-new');
  });

  it('ignores anonymous use and unknown-user clears', () => {
    saveSessionDraft(undefined, 'new', '不应保存');
    expect(loadSessionDraft(undefined, 'new')).toBe('');
    expect(window.localStorage.length).toBe(0);
    expect(() => clearAllSessionDrafts(undefined)).not.toThrow();
    saveSessionDraft('user-a', 'new', '文本');
    clearAllSessionDrafts('user-z');
    expect(loadSessionDraft('user-a', 'new')).toBe('文本');
  });

  it('caps runaway text and survives quota failures', () => {
    const long = '字'.repeat(40_000);
    saveSessionDraft('user-a', 'new', long);
    expect(loadSessionDraft('user-a', 'new')).toHaveLength(32_000);

    // Quota exceeded must degrade to no-op, never throw.
    const setter = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    expect(() => saveSessionDraft('user-a', 'new', '更多文本')).not.toThrow();
    setter.mockRestore();

    const brokenGet = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('unavailable', 'SecurityError');
    });
    expect(loadSessionDraft('user-a', 'new')).toBe('');
    brokenGet.mockRestore();
  });

  it('consumes old unsent text once and never writes another old product key', () => {
    localStorage.setItem('keeco.assistant.draft.user-a.new', '旧草稿');
    expect(loadSessionDraft('user-a', 'new')).toBe('旧草稿');
    expect(localStorage.getItem('keeco.assistant.draft.user-a.new')).toBeNull();
    expect(localStorage.getItem('keeco.session.draft.user-a.new')).toBe('旧草稿');
    saveSessionDraft('user-a', 'new', '新草稿');
    expect(localStorage.getItem('keeco.assistant.draft.user-a.new')).toBeNull();
  });

  it('isolates fixed version references and clears only the signing-out user', () => {
    const references = [{ resourceId: 'document-1', versionRef: 'v3' }];
    saveSessionReferences('user-a', 'session:s1', references);
    saveSessionReferences('user-b', 'session:s1', references);
    expect(loadSessionReferences('user-a', 'session:s2')).toEqual([]);
    expect(loadSessionReferences('user-a', 'session:s1')).toEqual(references);
    clearAllSessionDrafts('user-a');
    expect(loadSessionReferences('user-a', 'session:s1')).toEqual([]);
    expect(loadSessionReferences('user-b', 'session:s1')).toEqual(references);
  });

  it('round-trips capability drafts per scope and drops tampered shapes', () => {
    const capabilities = {
      modelId: 'model-x',
      knowledgeBaseIds: ['kb-1'],
      plugins: [
        { installationId: 'installed-text-tools', controlVersion: 2, operations: ['uppercase'] }
      ],
      executionOptions: {
        taskMode: 'plan' as const,
        approvalMode: 'full_access' as const,
        thinkingEffort: 'high' as const,
        speedPreference: 'fast' as const,
        modelParameters: { 'gen.temperature': 0.2 }
      },
      runtimeMode: { id: 'mode-fast', revision: 'r1' }
    };
    saveSessionCapabilities('user-a', 'session:s1', capabilities);
    expect(loadSessionCapabilities('user-a', 'session:s1')).toEqual(capabilities);
    // Retired selections never confer a plugin grant. Other draft choices survive.
    localStorage.setItem(
      'keeco.session.capabilities.user-a.session:retired',
      JSON.stringify({
        ...capabilities,
        plugins: undefined,
        applications: [{ installationId: 'retired' }]
      })
    );
    expect(loadSessionCapabilities('user-a', 'session:retired')).toEqual({
      ...capabilities,
      plugins: []
    });
    const officeCapabilities = {
      ...capabilities,
      plugins: [
        {
          cordis: { sourceNamespace: 'bundled', packageKey: 'office' } as const,
          operations: ['create', 'inspect']
        }
      ]
    };
    saveSessionCapabilities('user-a', 'session:office', officeCapabilities);
    expect(loadSessionCapabilities('user-a', 'session:office')).toEqual(officeCapabilities);
    expect(loadSessionCapabilities('user-a', 'new')).toEqual({
      modelId: 'auto',
      knowledgeBaseIds: [],
      plugins: [],
      executionOptions: {},
      runtimeMode: null
    });
    // Tampered shapes fall back to empty — admission re-verifies on send, so a
    // broken draft only loses convenience, never correctness.
    localStorage.setItem(
      'keeco.session.capabilities.user-a.session:s2',
      JSON.stringify({
        modelId: 'x',
        plugins: [{ installationId: 'p', controlVersion: 0, operations: [] }]
      })
    );
    expect(loadSessionCapabilities('user-a', 'session:s2').modelId).toBe('auto');
    localStorage.setItem('keeco.session.capabilities.user-a.session:s3', 'not json');
    expect(loadSessionCapabilities('user-a', 'session:s3').plugins).toEqual([]);
    // An all-default draft removes the key; clearSessionDraft clears both new families.
    saveSessionCapabilities('user-a', 'session:s1', {
      modelId: 'auto',
      knowledgeBaseIds: [],
      plugins: [],
      executionOptions: {},
      runtimeMode: null
    });
    expect(localStorage.getItem('keeco.session.capabilities.user-a.session:s1')).toBeNull();
    saveSessionCapabilities('user-a', 'session:s1', capabilities);
    clearSessionDraft('user-a', 'session:s1');
    expect(loadSessionCapabilities('user-a', 'session:s1').runtimeMode).toBeNull();
  });

  it('round-trips uploaded attachment refs and rejects incomplete shapes', () => {
    const refs = [
      { fileId: 'att_00000001', name: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 12 }
    ];
    saveSessionAttachmentRefs('user-a', 'session:s1', refs);
    expect(loadSessionAttachmentRefs('user-a', 'session:s1')).toEqual(refs);
    expect(loadSessionAttachmentRefs('user-a', 'new')).toEqual([]);
    localStorage.setItem(
      'keeco.session.attachments.user-a.session:s2',
      JSON.stringify([{ fileId: '', name: 'x', mimeType: 'text/plain', sizeBytes: 1 }])
    );
    expect(loadSessionAttachmentRefs('user-a', 'session:s2')).toEqual([]);
    localStorage.setItem('keeco.session.attachments.user-a.session:s3', ']no[');
    expect(loadSessionAttachmentRefs('user-a', 'session:s3')).toEqual([]);
    saveSessionAttachmentRefs('user-a', 'session:s1', []);
    expect(localStorage.getItem('keeco.session.attachments.user-a.session:s1')).toBeNull();
    clearAllSessionDrafts('user-a');
    expect(loadSessionAttachmentRefs('user-a', 'session:s1')).toEqual([]);
  });
});

it('restores input and runtime mode once, retains later edits, and clears stale resource references', () => {
  saveSessionDraft('user-a', 'session:s1', '未发送草稿');
  saveSessionReferences('user-a', 'session:s1', [
    { resourceId: 'later-file', versionRef: 'later-version' }
  ]);
  const recovery = {
    id: 'checkpoint-one',
    inputSeq: 2,
    draft: {
      text: '原消息',
      attachmentVersionIds: ['attachment-one'],
      runtimeMode: { id: 'mode-a', revision: 'r1' }
    }
  };
  expect(applySessionRecoveryDraft('user-a', 'session:s1', recovery)).toBe(true);
  expect(loadSessionDraft('user-a', 'session:s1')).toBe('原消息');
  expect(loadSessionCapabilities('user-a', 'session:s1').runtimeMode).toEqual({
    id: 'mode-a',
    revision: 'r1'
  });
  expect(loadSessionAttachmentRefs('user-a', 'session:s1').map((a) => a.fileId)).toEqual([
    'attachment-one'
  ]);
  expect(loadSessionReferences('user-a', 'session:s1')).toEqual([]);
  saveSessionDraft('user-a', 'session:s1', '修改后的原消息');
  expect(applySessionRecoveryDraft('user-a', 'session:s1', recovery)).toBe(false);
  expect(loadSessionDraft('user-a', 'session:s1')).toBe('修改后的原消息');
  expect(
    applySessionRecoveryDraft('user-a', 'session:s1', { ...recovery, id: 'checkpoint-two' })
  ).toBe(true);
  expect(loadSessionDraft('user-a', 'session:s1')).toBe('原消息');
  clearAllSessionDrafts('user-a');
  expect(applySessionRecoveryDraft('user-a', 'session:s1', recovery)).toBe(true);
});
