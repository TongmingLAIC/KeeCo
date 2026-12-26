import { candidateActivity } from '../session/activity';
import { useSessionEventRefresh } from '../session/useSessionEventRefresh';
import { useMemo, useState } from 'react';
import { CircleCheck } from 'lucide-react';
import creationIcon from '@keeco/plugins/authoring/icon.svg';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type {
  KeeCoCreationCandidate,
  KeeCoCreationKind,
  KeeCoCreationRelease
} from '@keeco/contracts';
import {
  useSessionContribution,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import { apiRequest } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { Button } from '@keeco/components/basic/Controls';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import '../session/SessionCreationCards.css';
import './creationSession.css';

// Plugin-owned presentation in the existing timeline slot. No session execution or input overrides.
export function CreationSession(owner: SessionExtensionOwner) {
  const { scopeKey, sessionId } = owner;
  const activity = candidateActivity(owner);
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const client = useQueryClient();
  const { user, status } = useAuth();
  const subject = authSubjectId(user);
  const ownsView = status === 'authenticated' && !!subject && !!activity;
  const queryKey = ['creation-candidate', scopeKey, sessionId];
  type Snapshot = { candidate: KeeCoCreationCandidate | null; token?: string };
  const query = useQuery({
    queryKey,
    enabled: ownsView,
    queryFn: async ({ signal }): Promise<Snapshot> => {
      const saved = client.getQueryData<Snapshot>(queryKey);
      const result = await apiRequest<Snapshot | { unchanged: true }>(
        `/api/v1/keeco-creation/sessions/${sessionId}/candidate`,
        { signal, query: { known: saved?.token } }
      );
      if ('unchanged' in result && saved) return saved;
      if ('candidate' in result) return result;
      throw Error(zh ? '请重新读取创作候选。' : 'Please reload the creation candidate.');
    },
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false
  });
  useSessionEventRefresh(
    ownsView,
    scopeKey,
    activity,
    () => query.refetch({ cancelRefetch: false }),
    query.isFetching
  );
  const candidate = ownsView ? query.data?.candidate : undefined;
  const contribution = useMemo(
    () => ({
      key: 'keeco.creation',
      timelineEntries:
        candidate && sessionId
          ? [
              {
                key: candidate.id,
                at: candidate.createdAt,
                node: (
                  <CreationCandidateCard
                    key={candidate.id}
                    candidate={candidate}
                    sessionId={sessionId}
                    scopeKey={scopeKey}
                    refreshError={query.isError}
                    onRefresh={() => void query.refetch()}
                  />
                )
              }
            ]
          : ownsView && query.isError
            ? [
                {
                  key: 'candidate-read-failure',
                  at: new Date(query.errorUpdatedAt).toISOString(),
                  node: (
                    <section
                      className="sess-creations"
                      aria-label={zh ? 'KeeCo 创作结果' : 'KeeCo Creator result'}
                    >
                      <StatusNotice
                        tone="error"
                        actions={
                          <Button onClick={() => void query.refetch()}>
                            {zh ? '重新读取' : 'Reload'}
                          </Button>
                        }
                      >
                        {zh
                          ? '当前会话的创作候选暂时无法读取。'
                          : 'The creation candidate for this conversation could not be read.'}
                      </StatusNotice>
                    </section>
                  )
                }
              ]
            : []
    }),
    [
      candidate,
      sessionId,
      scopeKey,
      ownsView,
      query.isError,
      query.errorUpdatedAt,
      query.refetch,
      zh
    ]
  );
  useSessionContribution({ scopeKey, sessionId }, contribution);
  return null;
}

const creationKindLabels: Record<KeeCoCreationKind, string> = {
  Skill: '技能',
  Agent: '智能体',
  Plugin: '插件',
  Workflow: '工作流'
};

function creationKindLabel(kind: KeeCoCreationKind, zh: boolean) {
  return zh ? creationKindLabels[kind] : kind;
}

export function CreationCandidateCard({
  candidate,
  sessionId,
  scopeKey,
  refreshError,
  onRefresh
}: {
  candidate: KeeCoCreationCandidate;
  sessionId: string;
  scopeKey: string;
  refreshError?: boolean;
  onRefresh(): void;
}) {
  const { i18n } = useTranslation();
  const zh = i18n.language.startsWith('zh');
  const client = useQueryClient();
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [release, setRelease] = useState<KeeCoCreationRelease | null>(candidate.release);
  const published = release ?? candidate.release;
  const t = (cn: string, en: string) => (zh ? cn : en);
  const receipt = candidate.generation;
  const changes = candidate.revisionChanges ?? candidate.changes;
  const publish = async () => {
    if (busy || published || refreshError) return;
    setBusy(true);
    setError(undefined);
    try {
      const saved = await apiRequest<KeeCoCreationRelease>(
        `/api/v1/keeco-creation/sessions/${sessionId}/candidates/${candidate.id}/publish`,
        { method: 'POST', body: { digest: candidate.digest } }
      );
      setRelease(saved);
      setReviewing(false);
      await client.invalidateQueries({ queryKey: ['creation-candidate', scopeKey, sessionId] });
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message.trim() : '';
      setError(
        raw && /[\u4e00-\u9fff]/u.test(raw)
          ? raw
          : t('发布未完成，请重试。', 'Publication failed. Please retry.')
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="sess-creations creation-candidate"
      aria-label={t('KeeCo 创作结果', 'KeeCo Creation result')}
    >
      <div className="creation-provider">
        <img src={creationIcon} width={24} height={24} alt="" />
        {t('KeeCo 创作', 'KeeCo Creation')}
      </div>
      <article className="sess-creation" aria-busy={busy}>
        <header className="sess-creation-header">
          <div className="sess-creation-heading">
            <div>
              <strong>{candidate.title}</strong>
              <p className="sess-creation-scope">
                {creationKindLabel(candidate.kind, zh)} · {candidate.version}
              </p>
            </div>
          </div>
          <span className="sess-creation-status" data-state={published ? 'published' : 'draft'}>
            {published ? t('已发布', 'Published') : t('候选已保存', 'Draft saved')}
          </span>
        </header>
        <p className="sess-creation-description">
          {t(
            '结构校验已通过。业务行为尚未在此候选上验证。',
            'Structure validated. Behavior has not been tested for this candidate.'
          )}
        </p>
        {receipt && (
          <p className="sess-creation-caption">
            {t(
              `生成 ${Math.ceil(receipt.durationMs / 1000)} 秒 · ${receipt.modelCalls} 次模型调用 · ${receipt.repairCount} 次修复`,
              `${Math.ceil(receipt.durationMs / 1000)}s · ${receipt.modelCalls} model calls · ${receipt.repairCount} repairs`
            )}
            {receipt.promptTokens !== undefined &&
              ` · ${t('输入', 'Input')} ${receipt.promptTokens}`}
            {receipt.completionTokens !== undefined &&
              ` · ${t('输出', 'Output')} ${receipt.completionTokens} tokens`}
            {!receipt.usageComplete && ` · ${t('用量回执不完整', 'Partial usage receipt')}`}
          </p>
        )}
        {candidate.brief && (
          <Disclosure>
            <Disclosure.Summary>{t('本次需求', 'Request')}</Disclosure.Summary>
            <p>{candidate.brief}</p>
          </Disclosure>
        )}
        <div className="sess-creation-resources">
          {candidate.files.map((file) => (
            <Disclosure className="creation-file" key={file.path}>
              <Disclosure.Summary>{file.path}</Disclosure.Summary>
              <CreationFileText text={file.text} />
            </Disclosure>
          ))}
        </div>
        {(candidate.baseId || candidate.previousId) && (
          <Disclosure>
            <Disclosure.Summary>
              {candidate.previousId
                ? t('本轮改动', 'Changes in this revision')
                : t('与基线的差异', 'Changes from baseline')}
            </Disclosure.Summary>
            {changes.map((change) => (
              <Disclosure key={change.path}>
                <Disclosure.Summary>{change.path}</Disclosure.Summary>
                <p>{t('修改前', 'Before')}</p>
                <CreationFileText text={change.before ?? t('新文件', 'New file')} />
                <p>{t('修改后', 'After')}</p>
                <CreationFileText text={change.after ?? t('已删除', 'Deleted')} />
              </Disclosure>
            ))}
          </Disclosure>
        )}
        <Disclosure open>
          <Disclosure.Summary>
            {t('操作、依赖与权限', 'Operations, dependencies and permissions')}
          </Disclosure.Summary>
          <dl className="creation-contract">
            <dt>{t('操作', 'Operations')}</dt>
            <dd>{candidate.operations.join(', ') || t('无', 'None')}</dd>
            <dt>{t('依赖', 'Dependencies')}</dt>
            <dd>{candidate.dependencies.join(', ') || t('无', 'None')}</dd>
            <dt>{t('权限', 'Permissions')}</dt>
            <dd>{candidate.permissions.join(', ') || t('无', 'None')}</dd>
          </dl>
        </Disclosure>
        {refreshError && (
          <StatusNotice
            tone="error"
            actions={<Button onClick={onRefresh}>{t('重新读取', 'Reload')}</Button>}
          >
            {t(
              '无法确认这是最新候选，请重新读取后发布。',
              'Could not verify the latest candidate. Reload before publishing.'
            )}
          </StatusNotice>
        )}
        {error && (
          <StatusNotice
            tone="error"
            actions={<Button onClick={onRefresh}>{t('刷新候选', 'Refresh candidate')}</Button>}
          >
            {error}
          </StatusNotice>
        )}
        {reviewing && !published && (
          <div className="creation-review">
            <p>
              {t(
                '请审阅上面的文件、差异及权限。确认后将此版本发布到个人资源库。',
                'Review the files, changes and permissions above. Confirm to publish this version to your personal library.'
              )}
              {(candidate.kind === 'Plugin' ||
                candidate.members.some((member) => member.kind === 'Plugin')) &&
                t(
                  '插件仍需通过安装和授权流程才能运行。',
                  ' Plugins still require installation and authorization to run.'
                )}
            </p>
            <div className="sess-creation-actions">
              <Button type="text" onClick={() => setReviewing(false)} disabled={busy}>
                {t('保留草稿', 'Keep draft')}
              </Button>
              <Button
                type="primary"
                loading={busy}
                disabled={!!refreshError}
                onClick={() => void publish()}
              >
                {t('确认发布此版本', 'Confirm publication')}
              </Button>
            </div>
          </div>
        )}
        {(!reviewing || published) && (
          <footer className="sess-creation-footer">
            {published ? (
              <p className="creation-published" role="status">
                <CircleCheck size={18} aria-hidden />
                {t(
                  '此版本已发布到个人资源库。',
                  'This version is published to your personal library.'
                )}
              </p>
            ) : (
              <>
                <p className="sess-creation-caption">
                  {t(
                    '继续在会话中说明修改要求，候选会保留到你确认发布。',
                    'Describe changes in this conversation. The candidate remains a draft until you confirm publication.'
                  )}
                </p>
                <Button onClick={() => setReviewing(true)} disabled={!!refreshError}>
                  {t('审阅并发布', 'Review and publish')}
                </Button>
              </>
            )}
          </footer>
        )}
      </article>
    </section>
  );
}

function CreationFileText({ text }: { text: string }) {
  const { i18n } = useTranslation();
  const [limit, setLimit] = useState(12000);
  return (
    <>
      <pre className="creation-file-text">
        <code>{text.slice(0, limit)}</code>
      </pre>
      {text.length > limit && (
        <Button onClick={() => setLimit((value) => value + 12000)}>
          {i18n.language.startsWith('zh')
            ? `继续读取（剩余 ${text.length - limit} 字符）`
            : `Read more (${text.length - limit} characters remaining)`}
        </Button>
      )}
    </>
  );
}
