import { experienceConversion } from '@keeco/shared/pluginUI/experienceConversion';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { SaveButton } from '@keeco/components/basic/Controls';
import { Alert, Button, Input, Modal, Skeleton, Space } from '@keeco/components/basic';
import { BookOpen } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { ApiError, apiProblemCode, createClientIdempotencyKey } from '@keeco/shared/api';

import {
  type ConversionJob,
  type ConversionJobRequest,
  type ExperienceSnapshot,
  type PrivateSkillDraft
} from '@keeco/shared/api/types/conversion';
import { useCurrentUser } from '@keeco/shared/auth';
import { keepUnchangedJson, useIdlePoll } from '@keeco/shared/hooks/useIdlePoll';
import './ExperienceSkillDraft.css';

const terminal = new Set(['completed', 'failed', 'cancelled']);
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : '操作未完成，请重试。';
type SavedRequest = { request: ConversionJobRequest; jobId?: string };

export function ExperienceSkillDraft({ matterId }: { matterId: string }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const user = useCurrentUser();
  if (!user?.tenantId) return null;
  return (
    <ScopedExperienceSkillDraft
      key={`${user.tenantId}:${user.id}:${matterId}`}
      matterId={matterId}
      tenantId={user.tenantId}
      userId={user.id}
    />
  );
}

function ScopedExperienceSkillDraft({
  matterId,
  tenantId,
  userId
}: {
  matterId: string;
  tenantId: string;
  userId: string;
}) {
  if (!experienceConversion) return <UnavailableSurface />;
  const { conversionApi } = experienceConversion;

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [snapshot, setSnapshot] = useState<ExperienceSnapshot>();
  const [prompt, setPrompt] = useState('');
  const [pending, setPending] = useState<ConversionJobRequest>();
  const [job, setJob] = useState<ConversionJob>();
  const [draft, setDraft] = useState<PrivateSkillDraft>();
  const [content, setContent] = useState('');
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const ledgerKey = useRef('');
  const busy = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function preview() {
    setOpen(true);
    setLoading(true);
    setError('');
    setSnapshot(undefined);
    setJob(undefined);
    setDraft(undefined);
    setPending(undefined);
    setEditing(false);
    try {
      const source = await conversionApi.previewExperience(matterId);
      if (!alive.current) return;
      if (
        source.tenantId !== tenantId ||
        source.ownerUserId !== userId ||
        source.matterId !== matterId
      )
        throw new Error('登录身份或来源已变化，请重新打开事项。');
      ledgerKey.current = `experience-skill:v1:${source.tenantId}:${source.ownerUserId}:${matterId}`;
      const raw = sessionStorage.getItem(ledgerKey.current);
      const saved = raw ? (JSON.parse(raw) as SavedRequest) : undefined;
      if (
        saved &&
        (saved.request?.experience?.matterId !== matterId || !saved.request.idempotencyKey)
      )
        throw new Error('先前的提交记录无法读取，请在能力转化中核对任务。');
      setSnapshot(source);
      setPending(saved?.request);
      setPrompt(
        saved?.request.prompt ?? `${source.title}：可复用技能\n请保留适用范围、限制和验收案例。`
      );
      if (saved?.jobId) {
        const existing = await conversionApi.getJob(saved.jobId);
        if (alive.current) {
          setJob(existing);
          setSnapshot(existing.experience ?? source);
        }
      }
    } catch (reason) {
      if (alive.current) setError(messageOf(reason));
    } finally {
      if (alive.current) setLoading(false);
    }
  }

  async function create() {
    if (!snapshot || !prompt.trim() || busy.current) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      const request: ConversionJobRequest = pending ?? {
        targetKind: 'skill',
        prompt: prompt.trim(),
        idempotencyKey: createClientIdempotencyKey('experience-skill'),
        experience: { matterId, expectedDigest: snapshot.digest }
      };
      sessionStorage.setItem(ledgerKey.current, JSON.stringify({ request }));
      setPending(request);
      const created = await conversionApi.createJob(request);
      sessionStorage.setItem(ledgerKey.current, JSON.stringify({ request, jobId: created.id }));
      if (alive.current) {
        setJob(created);
        setSnapshot(created.experience ?? snapshot);
      }
    } catch (reason) {
      if (alive.current) {
        setError(messageOf(reason));
        if (
          reason instanceof ApiError &&
          apiProblemCode(reason) === 'conversion_experience_changed'
        ) {
          sessionStorage.removeItem(ledgerKey.current);
          setPending(undefined);
          setSnapshot(undefined);
        }
      }
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  }

  const jobRef = useRef(job);
  jobRef.current = job;
  useIdlePoll({
    enabled: Boolean(open && job?.id && !terminal.has(job.status)),
    immediate: false,
    resetKey: job?.id ?? null,
    intervalMs: 2500,
    idleIntervalsMs: [2500, 5000, 10000],
    maxErrorIntervalMs: 15000,
    onError: (reason) => {
      if (alive.current) setError(messageOf(reason));
    },
    poll: async ({ signal }) => {
      const currentJob = jobRef.current;
      if (!currentJob?.id) return 'stop';
      const next = await conversionApi.getJob(currentJob.id, signal);
      if (signal.aborted || !alive.current || jobRef.current?.id !== currentJob.id) return 'stop';
      const stabilized = keepUnchangedJson(currentJob, next);
      if (stabilized !== currentJob) {
        jobRef.current = stabilized;
        setJob(stabilized);
      }
      if (terminal.has(next.status)) return 'stop';
      return stabilized !== currentJob ? 'active' : 'idle';
    }
  });

  const productReady =
    job?.status === 'completed' &&
    job.productId &&
    job.productRevision?.startsWith('draft:') &&
    job.writeReceipt?.operationId;
  useEffect(() => {
    if (!open || !productReady || !job?.productId) return;
    let cancelled = false;
    void conversionApi.getSkillDraft(job.productId).then(
      (value) => {
        if (!cancelled) {
          setDraft(value);
          setContent(value.content);
        }
      },
      (reason) => {
        if (!cancelled) setError(messageOf(reason));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [open, productReady, job?.productId]);

  async function saveDraft() {
    if (!draft || busy.current) return;
    busy.current = true;
    setSaving(true);
    setError('');
    try {
      const saved = await conversionApi.saveSkillDraft({
        skillId: draft.skillId,
        expectedRevision: draft.revision,
        sourceRef: draft.sourceRef,
        sourceDigest: draft.sourceDigest,
        content
      });
      if (alive.current) {
        setDraft(saved);
        setContent(saved.content);
        setEditing(false);
      }
    } catch (reason) {
      if (alive.current) setError(messageOf(reason));
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  }
  return (
    <>
      <Button icon={<BookOpen size={14} />} onClick={() => void preview()}>
        {interfaceCopy('生成技能草稿')}
      </Button>
      <Modal
        open={open}
        title={interfaceCopy('从已验收事项生成技能草稿')}
        overlaySize="standard"
        onCancel={() => {
          if (!saving) setOpen(false);
        }}
        footer={
          <Space>
            <Button disabled={saving} onClick={() => setOpen(false)}>
              {interfaceCopy('关闭')}
            </Button>
            {!job && snapshot ? (
              <Button type="primary" loading={saving} onClick={() => void create()}>
                {pending ? interfaceCopy('重试同一份内容') : interfaceCopy('生成草稿')}
              </Button>
            ) : null}
            {editing ? (
              <SaveButton variant="solid" loading={saving} onClick={() => void saveDraft()}>
                {interfaceCopy('保存修改')}
              </SaveButton>
            ) : null}
          </Space>
        }
      >
        {error ? (
          <Alert
            type="error"
            showIcon
            title={interfaceCopy('操作尚未完成')}
            description={error}
            action={
              !snapshot && !loading ? (
                <Button onClick={() => void preview()}>{interfaceCopy('重新核对来源')}</Button>
              ) : undefined
            }
          />
        ) : null}
        {loading ? (
          <Skeleton active />
        ) : snapshot ? (
          <>
            <p>
              {interfaceCopy('来源：')}
              <a href={`/matter?matterId=${encodeURIComponent(snapshot.matterId)}`}>
                {snapshot.title}
              </a>
            </p>
            <Alert
              type="info"
              showIcon
              title={interfaceCopy('已完成人工验收')}
              description={snapshot.acceptance.summary}
            />
            <Disclosure style={{ margin: '16px 0' }}>
              <Disclosure.Summary>{interfaceCopy('查看来源、目标与记忆')}</Disclosure.Summary>
              <p>{snapshot.description}</p>
              <p style={{ whiteSpace: 'pre-wrap' }}>
                {snapshot.memory || interfaceCopy('没有额外记忆。')}
              </p>
              <ul>
                {snapshot.goals.flatMap((goal) =>
                  goal.criteria.map((criterion, index) => (
                    <li key={`${goal.bindingId}:${index}`}>{criterion}</li>
                  ))
                )}
              </ul>
              <p>
                {interfaceCopy('人工提供的验收引用：')}
                {snapshot.acceptance.evidenceRefs?.join('、') || interfaceCopy('无')}
              </p>
            </Disclosure>
            {!job ? (
              <label>
                {interfaceCopy('复用范围与限制')}
                <Input.TextArea
                  rows={4}
                  value={prompt}
                  disabled={Boolean(pending)}
                  onChange={(event) => setPrompt(event.target.value)}
                  maxLength={4000}
                />
              </label>
            ) : (
              <Alert
                type={job.status === 'failed' ? 'error' : draft ? 'success' : 'info'}
                showIcon
                title={
                  draft
                    ? interfaceCopy('技能草稿已保存，等待核对')
                    : job.status === 'failed'
                      ? interfaceCopy('生成失败')
                      : job.status === 'cancelled'
                        ? interfaceCopy('转化已取消')
                        : interfaceCopy('转化任务已创建')
                }
                description={
                  job.lastError || (draft ? '可以继续编辑并保存草稿。' : '尚未生成草稿内容。')
                }
              />
            )}
            {draft ? (
              <section style={{ marginTop: 16 }} aria-label={interfaceCopy('技能草稿')}>
                <Space>
                  <strong>{interfaceCopy('草稿内容')}</strong>
                  <span>
                    {interfaceCopy('版本 ')}
                    {draft.revision}
                  </span>
                  <Button type="text" onClick={() => setEditing((value) => !value)}>
                    {editing ? interfaceCopy('预览') : interfaceCopy('编辑')}
                  </Button>
                </Space>
                {editing ? (
                  <Input.TextArea
                    rows={16}
                    value={content}
                    onChange={(event) => setContent(event.target.value)}
                  />
                ) : (
                  <div className="experience-skill-draft-markdown">
                    <ReactMarkdown>{content}</ReactMarkdown>
                  </div>
                )}
              </section>
            ) : null}
          </>
        ) : null}
      </Modal>
    </>
  );
}
