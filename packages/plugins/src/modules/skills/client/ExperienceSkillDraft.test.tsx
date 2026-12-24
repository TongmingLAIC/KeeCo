import { webcrypto } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@keeco/shared/api';
import { conversionApi } from '@keeco/plugins/conversion/client/api/conversion';
import { type ExperienceSnapshot, type ConversionJob } from '@keeco/shared/api/types/conversion';
import { ExperienceSkillDraft } from './ExperienceSkillDraft';

const actor = vi.hoisted(() => ({ tenantId: 'tenant-a', id: 'user-a' }));
vi.mock('@keeco/shared/auth', () => ({ useCurrentUser: () => actor }));

vi.mock('@keeco/plugins/conversion/client/api/conversion', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@keeco/plugins/conversion/client/api/conversion')>();
  return {
    ...actual,
    conversionApi: {
      previewExperience: vi.fn(),
      createJob: vi.fn(),
      getJob: vi.fn(),
      getSkillDraft: vi.fn(),
      saveSkillDraft: vi.fn()
    }
  };
});

const snapshot: ExperienceSnapshot = {
  version: 1,
  id: 'experience:one',
  digest: `sha256:${'a'.repeat(64)}`,
  tenantId: 'tenant-a',
  ownerUserId: 'user-a',
  matterId: 'matter-1',
  rowVersion: 5,
  factRevision: 2,
  title: '质量复核',
  description: '复核来料',
  memory: '缺少资料时停止验收',
  memoryRevision: 1,
  goals: [],
  acceptance: {
    eventId: 'acceptance-1',
    actorId: 'user-a',
    sequence: 4,
    occurredAt: '2026-09-06T10:00:00Z',
    summary: '复检通过',
    evidenceRefs: []
  }
};
const job = {
  id: 'job-1',
  targetKind: 'skill',
  status: 'waiting_product',
  prompt: '质量复核',
  events: [],
  createdAt: '',
  updatedAt: '',
  experience: snapshot
} satisfies ConversionJob;
beforeEach(() => {
  actor.id = 'user-a';
  vi.stubGlobal('crypto', webcrypto);
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.mocked(conversionApi.previewExperience).mockResolvedValue(snapshot);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const open = async () => {
  fireEvent.click(screen.getByRole('button', { name: '生成技能草稿' }));
  await screen.findByRole('button', { name: '生成草稿' });
};

it('keeps the reviewed source and request key across a lost response and remount', async () => {
  vi.mocked(conversionApi.createJob)
    .mockRejectedValueOnce(new Error('响应未收到'))
    .mockResolvedValue(job);
  const first = render(<ExperienceSkillDraft matterId="matter-1" />);
  await open();
  fireEvent.click(screen.getByRole('button', { name: '生成草稿' }));
  await screen.findByText('响应未收到');
  const request = vi.mocked(conversionApi.createJob).mock.calls[0][0];
  expect(request.experience?.expectedDigest).toBe(snapshot.digest);
  first.unmount();
  render(<ExperienceSkillDraft matterId="matter-1" />);
  fireEvent.click(screen.getByRole('button', { name: '生成技能草稿' }));
  fireEvent.click(await screen.findByRole('button', { name: '重试同一份内容' }));
  await waitFor(() => expect(conversionApi.createJob).toHaveBeenCalledTimes(2));
  expect(vi.mocked(conversionApi.createJob).mock.calls[1][0]).toEqual(request);
  expect(await screen.findByText('转化任务已创建')).toBeTruthy();
  expect(screen.queryByText('技能草稿已保存，等待核对')).toBeNull();
});
it('does not claim a draft was generated when the result lacks its write receipt', async () => {
  vi.mocked(conversionApi.createJob).mockResolvedValue({
    ...job,
    status: 'completed',
    productId: 'skill-empty',
    productRevision: 'draft:1'
  });
  render(<ExperienceSkillDraft matterId="matter-1" />);
  await open();
  fireEvent.click(screen.getByRole('button', { name: '生成草稿' }));
  await screen.findByText('转化任务已创建');
  expect(conversionApi.getSkillDraft).not.toHaveBeenCalled();
  expect(screen.queryByText('技能草稿已保存，等待核对')).toBeNull();
});
it('opens the real draft and saves edits with its exact version', async () => {
  vi.mocked(conversionApi.createJob).mockResolvedValue({
    ...job,
    status: 'completed',
    productId: 'skill-1',
    productRevision: 'draft:1',
    writeReceipt: { operationId: 'write-1' }
  });
  const draft = {
    skillId: 'skill-1',
    revision: 1,
    sourceRef: snapshot.id,
    sourceDigest: snapshot.digest,
    content: '# 复核步骤\n缺少资料时停止验收',
    contentDigest: 'draft-digest',
    updatedAt: ''
  };
  vi.mocked(conversionApi.getSkillDraft).mockResolvedValue(draft);
  vi.mocked(conversionApi.saveSkillDraft).mockResolvedValue({
    ...draft,
    revision: 2,
    content: '# 修改后的步骤'
  });
  render(<ExperienceSkillDraft matterId="matter-1" />);
  await open();
  fireEvent.click(screen.getByRole('button', { name: '生成草稿' }));
  await screen.findByText('技能草稿已保存，等待核对');
  fireEvent.click(screen.getByRole('button', { name: '编辑' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '# 修改后的步骤' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
  await waitFor(() =>
    expect(conversionApi.saveSkillDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedRevision: 1,
        content: '# 修改后的步骤',
        sourceDigest: snapshot.digest
      })
    )
  );
  expect(await screen.findByRole('heading', { name: '修改后的步骤' })).toBeTruthy();
});
it('blocks draft generation when the accepted source cannot be read', async () => {
  vi.mocked(conversionApi.previewExperience).mockRejectedValue(new Error('不可访问来源事项'));
  render(<ExperienceSkillDraft matterId="matter-1" />);
  fireEvent.click(screen.getByRole('button', { name: '生成技能草稿' }));
  await screen.findByText('不可访问来源事项');
  expect(screen.queryByRole('button', { name: '生成草稿' })).toBeNull();
  expect(conversionApi.createJob).not.toHaveBeenCalled();
});

it('clears reviewed experience when the current user changes', async () => {
  const view = render(<ExperienceSkillDraft matterId="matter-1" />);
  await open();
  expect(screen.getByText('复检通过')).toBeTruthy();
  actor.id = 'user-other';
  view.rerender(<ExperienceSkillDraft matterId="matter-1" />);
  expect(screen.queryByText('复检通过')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '生成技能草稿' }));
  await screen.findByText('登录身份或来源已变化，请重新打开事项。');
  expect(screen.queryByRole('button', { name: '生成草稿' })).toBeNull();
});

it('backs off unchanged job status polls and stops polling on a permanent 404', async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(conversionApi.createJob).mockResolvedValue(job);
    vi.mocked(conversionApi.getJob)
      .mockResolvedValueOnce({ ...job })
      .mockResolvedValueOnce({ ...job })
      .mockRejectedValueOnce(new ApiError(404, '任务不存在'));

    render(<ExperienceSkillDraft matterId="matter-1" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '生成技能草稿' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '生成草稿' }));
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(0);

    // Poll #1 at 2.5s (unchanged -> next at 2.5s), poll #2 at +2.5s (unchanged -> backs off to 5s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(2);

    // Poll #3 at +2.5s (total 5s) hits 404 -> displays error and stops polling permanently.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(3);
    expect(screen.getByText('任务不存在')).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(conversionApi.getJob).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it('cancels a slow status request when hidden and stops after a terminal response', async () => {
  vi.mocked(conversionApi.createJob).mockResolvedValue(job);
  vi.mocked(conversionApi.getJob)
    .mockImplementationOnce(
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    )
    .mockResolvedValueOnce({ ...job, status: 'completed' });
  render(<ExperienceSkillDraft matterId="matter-1" />);
  await open();

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.useFakeTimers();
  try {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '生成草稿' })));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(conversionApi.getJob).toHaveBeenCalledOnce();
    const requestSignal = vi.mocked(conversionApi.getJob).mock.calls[0]?.[1];
    expect(requestSignal?.aborted).toBe(false);

    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(requestSignal?.aborted).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(conversionApi.getJob).toHaveBeenCalledOnce();

    hidden.mockReturnValue(false);
    await act(async () => fireEvent(document, new Event('visibilitychange')));
    expect(conversionApi.getJob).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(conversionApi.getJob).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    hidden.mockRestore();
  }
});
