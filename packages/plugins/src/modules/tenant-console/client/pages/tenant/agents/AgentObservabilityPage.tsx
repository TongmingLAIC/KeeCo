import { agentAuthoring } from '@keeco/shared/pluginUI/agentAuthoring';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StateIcon, StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useManagementDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  copyTextToClipboard,
  Disclosure,
  FilePicker,
  Button,
  Form,
  Grid,
  Input,
  Modal,
  Select,
  Table,
  Tag
} from '@keeco/components/basic';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useQuery } from '@tanstack/react-query';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  Check,
  ChevronRight,
  CircleX,
  History,
  Info,
  Link2,
  Play,
  RotateCw,
  Route,
  TriangleAlert
} from 'lucide-react';
import {
  ApiError,
  apiGet,
  createClientIdempotencyKey,
  type WorkflowEffectJournalView,
  type WorkflowExecutionObservationView,
  type WorkflowExecutionView
} from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import { workflowActivity } from '@keeco/shared/pluginUI/workflowActivity';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import {
  useRecordAttestation,
  useSavedAttestation,
  useManagedWorkflowObservation,
  useManagedWorkflowPages,
  useAttestationCandidate,
  uploadReceipt
} from './useManagedWorkflowRuns';
import { ProPageContainer } from '@keeco/components/advanced';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import {
  ListToolbar,
  PageActionsSlot,
  PageHeader,
  PagePanel
} from '@keeco/components/advanced/PageSkeletons';

import { useCan } from '@keeco/shared/auth';
import { useUsers } from '@keeco/shared/hooks';
import { MetricCard, MetricGrid } from '@keeco/components/advanced/MetricCard';
import { workflowRuns } from '@keeco/shared/pluginUI/workflowRuns';
import { buildSessionTrace, type SessionTracePair } from './sessionTraceReading';
import type { MonitorEvent } from './sessionMonitorEvents';
import { useSessionMonitorRuns, type SessionMonitorRun } from './useSessionMonitorRuns';
import { rebaseAdminHref, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { RefreshControl, useDebouncedParam } from './monitorControls';
import { workflowEditorPath } from './agentRoutes';
import './AgentObservabilityPage.css';
import './ExecutionDetail.css';
import { EnterpriseDetailHeader } from '../EnterpriseDetailHeader';

interface ResolutionFormValues {
  outcome: 'confirmed_applied' | 'confirmed_not_applied';
  receiptRef: string;
  receiptDigest: string;
  reason: string;
}

interface RunRow {
  id: string;
  kind: 'workflow' | 'session';
  title: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  revision?: string | null;
  reason?: string;
  attention: boolean;
  sessionId?: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  round?: number | null;
  cancelRequestedAt?: string | null;
  awaitsApproval?: boolean;
  awaitsAnswer?: boolean;
  workflow?: WorkflowExecutionView;
}

/** Resolves workflow and member names from lists the console already reads; ids stay as the fallback. */
function useDisplayNames() {
  const workflows = agentAuthoring?.useWorkflows({ staleTime: 60_000 });
  const canReadMembers = useCan('user.create');
  const users = useUsers({ enabled: canReadMembers, staleTime: 60_000 });
  return useMemo(() => {
    const workflowNames = new Map(
      (workflows?.data ?? []).map((item) => [item.id, item.name.trim() || item.id])
    );
    const userNames = new Map(
      (users.data ?? []).map((user) => [user.id, user.displayName || user.email || user.id])
    );
    return {
      hasWorkflow: (id: string) => workflowNames.has(id),
      workflow: (id?: string | null) => (id ? (workflowNames.get(id) ?? id) : undefined),
      user: (id?: string | null) => (id ? (userNames.get(id) ?? id) : undefined)
    };
  }, [users.data, workflows?.data]);
}

const nativeStatuses: Record<string, string> = {
  pending: 'queued',
  canceling: 'cancelling',
  canceled: 'cancelled'
};
const triggerLabels: Record<string, string> = {
  manual: '手动触发',
  schedule: '定时触发',
  event: '事件触发',
  http: 'HTTP',
  webhook: 'HTTP',
  queue: '排队触发',
  agentCall: '会话调用',
  conversation: '对话触发'
};
const pairKinds: Record<SessionTracePair['kind'], string> = {
  model: '模型请求',
  tool: '工具',
  agent: '子智能体',
  user: '用户',
  record: '记录'
};

function pendingEffect(effect: WorkflowEffectJournalView) {
  return effect.canAttest ?? (effect.status === 'unknown' && !effect.attestation);
}

function operationName(
  observation: WorkflowExecutionObservationView | undefined,
  effect: WorkflowEffectJournalView
) {
  const node = observation?.nodeRuns?.find((item) => item.id === effect.nodeRunId);
  return node?.displayName || node?.nodeId || effect.id;
}

function resolutionErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return '当前身份没有核验此操作的权限。';
    if (error.status === 404) return '这条证据已不可用，请重新读取。';
    if (error.status === 409) return '操作证据已变化或已有核验记录，请重新读取。';
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return '核验结果未保存，请重试';
}

function fileSize(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function dateParts(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const time = date.toLocaleTimeString('zh-CN', { hour12: false });
  return { stamp: `${month}-${day} ${time}`, time };
}

function zoneLabel(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const hours = Math.floor(Math.abs(offset) / 60);
  const minutes = Math.abs(offset) % 60;
  return `UTC${sign}${hours}${minutes ? ':' + String(minutes).padStart(2, '0') : ''}`;
}

function formatElapsed(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return '未返回';
  if (ms < 60000) {
    const seconds = ms / 1000;
    return `${Number(seconds.toFixed(2))} 秒`;
  }
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}

function elapsedMs(row: RunRow) {
  const terminal = ['succeeded', 'failed', 'dead_letter', 'cancelled', 'canceled'].includes(
    row.status
  );
  return (terminal ? Date.parse(row.updatedAt) : Date.now()) - Date.parse(row.createdAt);
}

function cancelPending(row: RunRow) {
  return (
    row.status === 'cancelling' ||
    row.status === 'canceling' ||
    ((row.status === 'running' || row.status === 'waiting') && Boolean(row.cancelRequestedAt))
  );
}

function listStatus(row: RunRow) {
  if (cancelPending(row)) return '取消中';
  if (row.status === 'cancelled' || row.status === 'canceled') return '已取消';
  if (row.status === 'dead_letter') return '需要人工处理';
  if (row.status === 'failed') return '失败';
  if (row.status === 'succeeded') return '成功';
  if (
    row.awaitsApproval ||
    (row.workflow?.attention?.approvals && row.workflow.attention.actionable > 0)
  )
    return '等待授权';
  if (row.workflow?.attention?.approvals) return '等待他人';
  if (row.awaitsAnswer || row.workflow?.attention?.questions) return '等待回答';
  if (row.status === 'queued' || row.status === 'pending') return '排队中';
  if (row.status === 'running' || row.status === 'waiting' || row.status === 'suspended')
    return '运行中';
  return (
    workflowRuns?.workflowExecutionStatusPresentation(row.status, row.workflow?.attention).label ??
    row.status
  );
}

function needsVerification(row: RunRow) {
  return (
    Boolean(row.workflow?.pendingAttestations) ||
    row.workflow?.failureCode === 'effect_outcome_unknown' ||
    row.reason === '外部结果待核验'
  );
}

function activityLines(row: RunRow) {
  if (cancelPending(row)) return { node: '当前步骤', reason: '已发送取消请求' };
  if (row.status === 'cancelled' || row.status === 'canceled')
    return { node: '当前步骤', reason: '已取消' };
  if (needsVerification(row)) return { node: '外部操作', reason: '外部结果不确定' };
  if (row.awaitsApproval || row.workflow?.attention?.approvals)
    return {
      node: '等待授权',
      reason:
        row.workflow?.attention && row.workflow.attention.actionable < 1
          ? '等待他人处理'
          : '尚未执行'
    };
  if (row.awaitsAnswer || row.workflow?.attention?.questions)
    return { node: '等待回答', reason: '等待发起人回答' };
  if (row.status === 'queued' || row.status === 'pending')
    return { node: '等待调度', reason: '尚未开始' };
  if (
    ['running', 'waiting', 'suspended'].includes(row.status) &&
    row.workflow &&
    !row.workflow.attention
  )
    return { node: '执行中', reason: '待确认' };
  if (row.status === 'running') return { node: '执行中', reason: '仍在运行' };
  if (row.status === 'succeeded') return { node: '已完成', reason: '已返回结果' };
  if (row.reason) return { node: '当前步骤', reason: row.reason };
  return { node: '当前步骤', reason: '未记录' };
}

function phaseNote(row: RunRow) {
  if (cancelPending(row)) return '等待停止确认';
  if (row.status === 'queued' || row.status === 'pending') return '排队';
  if (row.attention && ['running', 'waiting', 'suspended'].includes(row.status)) return '含等待';
  if (['running', 'waiting', 'suspended'].includes(row.status)) return '仍在运行';
  if (row.kind === 'workflow' && (row.status === 'failed' || row.status === 'dead_letter'))
    return '已停止';
  if (['succeeded', 'failed', 'cancelled', 'canceled'].includes(row.status)) return '已结束';
  return '';
}

function versionLine(row: Pick<RunRow, 'kind' | 'revision' | 'round' | 'workflow'>) {
  if (row.kind === 'session') {
    const round = Number(row.round);
    return Number.isInteger(round) && round > 0 ? `会话运行 · 第 ${round} 轮` : '会话运行';
  }
  const mode =
    row.workflow?.runtimeAuthority === 'debug'
      ? '调试'
      : row.workflow?.runtimeAuthority === 'production'
        ? '生产'
        : '';
  const revision =
    row.revision && !row.revision.startsWith('sha256:') ? row.revision : '版本未返回';
  return ['工作流', mode, revision].filter(Boolean).join(' · ');
}

function sourceLines(row: RunRow) {
  if (row.kind === 'session')
    return [row.ownerName || row.ownerEmail || '发起人未返回', '会话消息'];
  const channel = row.workflow?.triggerKind ? triggerLabels[row.workflow.triggerKind] : '';
  return [channel || '来源未返回'];
}

function timeNote(row: RunRow) {
  const updated = dateParts(row.updatedAt);
  const terminal = ['succeeded', 'failed', 'dead_letter', 'cancelled', 'canceled'].includes(
    row.status
  );
  if (row.kind === 'session' && terminal)
    return updated ? `本轮结束 ${updated.time}` : '本轮已结束';
  return updated ? `更新 ${updated.time}` : '更新未返回';
}

function executionStateLabel(status: string) {
  if (status === 'cancelling' || status === 'canceling') return '取消中';
  if (status === 'cancelled' || status === 'canceled') return '已取消';
  if (status === 'dead_letter') return '需要人工处理';
  if (status === 'failed') return '失败';
  if (status === 'succeeded') return '成功';
  if (status === 'queued' || status === 'pending') return '排队中';
  if (status === 'running' || status === 'waiting' || status === 'suspended') return '运行中';
  return workflowRuns?.workflowExecutionStatusPresentation(status).label ?? status;
}

function cancelFact(status: string, requestedAt?: string | null) {
  if (status === 'cancelled' || status === 'canceled') return '已取消';
  if (status === 'cancelling' || status === 'canceling') return '已发送取消请求，停止尚未确认';
  if (requestedAt) return '已记录取消请求，当前状态尚未取消';
  return '未取消';
}

function cardTone(status: string) {
  if (['succeeded', 'success', 'compensated', 'confirmed_applied'].includes(status))
    return 'success';
  if (['failed', 'timed_out', 'error'].includes(status)) return 'error';
  if (['unknown', 'waiting', 'cancelling', 'canceling'].includes(status)) return 'warning';
  if (status === 'running') return 'info';
  return 'muted';
}

/** Only non-`none` side effects are journaled; tell a retry-safe write from an unverifiable one. */
function effectClassLabel(effectClass: string): string {
  if (effectClass === 'idempotent') return '可重复写入';
  if (effectClass === 'external-unknown') return '外部影响';
  return '外部操作';
}

function effectLabel(effect: WorkflowEffectJournalView) {
  if (effect.attestation)
    return effect.attestation.outcome === 'confirmed_applied' ? '已核验发生' : '已核验未发生';
  if (effect.status === 'unknown' || pendingEffect(effect)) return '结果不确定';
  // status can be a resolution outcome (confirmed_applied / confirmed_not_applied)
  // without an attestation; the shared helper names every ledger code.
  return workflowRuns?.workflowEffectStatusLabel(effect.status) ?? effect.status;
}

function UnknownEffectResolutionModal({
  executionId,
  onClose,
  onSettled
}: {
  executionId?: string;
  onClose: () => void;
  onSettled: (effectId: string) => void;
}) {
  const { tid } = useAdminRouteQuery();
  const [issue, setIssue] = useState('');
  const [needsReview, setNeedsReview] = useState(false);
  const [form] = Form.useForm<ResolutionFormValues>();
  const observationQuery = useManagedWorkflowObservation(executionId, false);
  const unknownEffects = useMemo(
    () => (observationQuery.data?.effects ?? []).filter(pendingEffect),
    [observationQuery.data?.effects]
  );
  const [receiptName, setReceiptName] = useState('');
  const [receiptSize, setReceiptSize] = useState<number>();
  const [uploading, setUploading] = useState(false);
  const [effectId, setEffectId] = useState<string>();
  const selectedEffectId = useRef<string | undefined>(undefined);
  const [resolutionKey, setResolutionKey] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const candidateQuery = useAttestationCandidate(executionId, effectId);
  const resolutionMutation = useRecordAttestation();
  const outcome = Form.useWatch('outcome', form);
  const reason = Form.useWatch('reason', form);
  const receipt = Form.useWatch('receiptRef', form);
  const drafts = useManagementDraft(
    Boolean(executionId && (outcome || reason || receipt || receiptName)),
    resolutionMutation.isPending || uploading
  );
  const complete = Boolean(outcome && reason?.trim() && receipt);
  const selected = unknownEffects.find((effect) => effect.id === effectId);

  useEffect(() => {
    if (!executionId) {
      setEffectId(undefined);
      setResolutionKey('');
      setReceiptName('');
      setReceiptSize(undefined);
      form.resetFields();
      return;
    }
    if (unknownEffects.length === 1 && !effectId) setEffectId(unknownEffects[0]!.id);
  }, [effectId, executionId, form, unknownEffects]);

  useEffect(() => {
    if (!effectId) {
      selectedEffectId.current = undefined;
      return;
    }
    if (selectedEffectId.current === effectId) return;
    selectedEffectId.current = effectId;
    setReceiptName('');
    setReceiptSize(undefined);
    setIssue('');
    setNeedsReview(false);
    setResolutionKey(createClientIdempotencyKey('effect-resolution'));
    form.resetFields();
  }, [effectId, form]);

  const candidate = candidateQuery.data?.effectId === effectId ? candidateQuery.data : undefined;
  const reloadEvidence = async () => {
    const observation = await observationQuery.refetch();
    const result = await candidateQuery.refetch();
    if (
      !observation.error &&
      !result.error &&
      result.data?.effectId === effectId &&
      (observation.data?.effects ?? []).some(
        (effect) => effect.id === effectId && pendingEffect(effect)
      )
    ) {
      setIssue('');
      setNeedsReview(false);
      setResolutionKey(createClientIdempotencyKey('effect-resolution'));
    }
  };
  const submit = async () => {
    if (
      !executionId ||
      !candidate ||
      !resolutionKey ||
      !complete ||
      needsReview ||
      uploading ||
      resolutionMutation.isPending ||
      candidateQuery.error ||
      observationQuery.error ||
      candidateQuery.isFetching ||
      !unknownEffects.some((effect) => effect.id === effectId)
    )
      return;
    try {
      const values = await form.validateFields();
      const result = await resolutionMutation.mutateAsync({
        executionId,
        body: {
          effectKey: candidate.effectKey,
          resolutionKey,
          outcome: values.outcome,
          expectedVersion: candidate.version,
          expectedFenceToken: candidate.fenceToken,
          expectedRequestDigest: candidate.requestDigest,
          expectedProviderRef: candidate.providerRef,
          receiptRef: values.receiptRef.trim(),
          receiptDigest: values.receiptDigest.trim(),
          reason: values.reason.trim()
        }
      });
      if (drafts) drafts.navigate(() => onSettled(result.effect.effectKey));
      else onSettled(result.effect.effectKey);
    } catch (error) {
      if (error && typeof error === 'object' && 'errorFields' in error) return;
      setIssue(resolutionErrorMessage(error));
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) setNeedsReview(true);
    }
  };
  const mobile = useMobileForm();
  const layout = mobile ? 'vertical' : 'horizontal';
  const labelCol = mobile ? undefined : { span: 7 };
  const busy = resolutionMutation.isPending || uploading || observationQuery.isLoading;
  const names = useDisplayNames();
  const context = selected
    ? `${names.workflow(observationQuery.data?.execution.workflowId) || '当前运行'} · ${operationName(observationQuery.data, selected)} · 第 ${selected.attemptNumber} 次尝试`
    : '请选择待核验操作';

  return (
    <Modal
      title={
        <span className="execution-monitor-verify-heading">
          <Activity size={20} aria-hidden />
          核验外部结果
        </span>
      }
      centered
      overlaySize="standard"
      open={Boolean(executionId)}
      onCancel={() => {
        if (!resolutionMutation.isPending) onClose();
      }}
      onOk={() => void (needsReview ? reloadEvidence() : submit())}
      okText={needsReview ? '重新读取证据' : '提交核验结果'}
      cancelText="取消"
      okButtonProps={{
        disabled: needsReview
          ? false
          : !complete ||
            !unknownEffects.some((effect) => effect.id === effectId) ||
            !candidate ||
            !!candidateQuery.error ||
            !!observationQuery.error ||
            candidateQuery.isFetching ||
            candidateQuery.isLoading,
        loading: resolutionMutation.isPending || (needsReview && candidateQuery.isFetching)
      }}
      destroyOnHidden
    >
      <div className="execution-monitor-form">
        <p className="execution-monitor-meta">{context}</p>
        <Alert
          type="warning"
          showIcon
          title={
            needsReview
              ? '证据已变化，尚未保存核验结果'
              : '提交仅保存本次核验记录，不重放写入或继续运行。'
          }
          description={needsReview ? '保留本次填写；重新读取后核对操作与回执，再提交。' : undefined}
        />
        {issue && !needsReview && <Alert type="error" title={issue} />}
        {observationQuery.error ? (
          <Alert
            type="error"
            showIcon
            title="待核验操作读取失败"
            description={resolutionErrorMessage(observationQuery.error)}
            action={<Button onClick={() => void observationQuery.refetch()}>重试</Button>}
          />
        ) : null}
        {!observationQuery.error && !observationQuery.isLoading && unknownEffects.length === 0 ? (
          <Alert
            type="info"
            showIcon
            title="当前运行没有待核验操作"
            description="请返回运行详情查看最新状态。"
          />
        ) : null}
        {unknownEffects.length > 0 || effectId ? (
          <>
            <Form.Item
              layout={layout}
              className="execution-monitor-effect"
              labelCol={labelCol}
              labelAlign="left"
              colon={false}
              label="待核验操作"
              required
              extra={unknownEffects.length > 1 ? '切换操作后重新填写结论、回执与依据。' : undefined}
            >
              <Select
                value={effectId}
                aria-label="待核验操作"
                placeholder="选择待核验操作"
                disabled={busy}
                onChange={setEffectId}
                options={unknownEffects.map((effect) => ({
                  value: effect.id,
                  label: `${operationName(observationQuery.data, effect)} · 第 ${effect.attemptNumber} 次尝试`
                }))}
              />
            </Form.Item>
            {candidateQuery.error ? (
              <Alert
                type="error"
                showIcon
                title="所选操作证据读取失败"
                description={resolutionErrorMessage(candidateQuery.error)}
                action={<Button onClick={() => void candidateQuery.refetch()}>重试</Button>}
              />
            ) : null}
            {candidate ? (
              <FieldGrid
                items={[
                  { label: '外部应用', value: candidate.providerRef },
                  {
                    label: '操作对象',
                    value: selected
                      ? operationName(observationQuery.data, selected)
                      : candidate.effectId
                  }
                ]}
              />
            ) : null}
            {effectId ? (
              <Form<ResolutionFormValues>
                form={form}
                layout={layout}
                labelCol={labelCol}
                labelAlign="left"
                colon={false}
                disabled={!candidate || resolutionMutation.isPending}
              >
                <Form.Item
                  name="outcome"
                  label="核验结论"
                  rules={[{ required: true, message: '请选择核验结论' }]}
                >
                  <Select
                    placeholder="请选择核验结论"
                    options={[
                      { value: 'confirmed_applied', label: '已确认生效' },
                      { value: 'confirmed_not_applied', label: '已确认未生效' }
                    ]}
                  />
                </Form.Item>
                <Form.Item label="外部回执文件" required>
                  <div className="execution-monitor-receipt">
                    <span>{receiptName || '尚未上传回执'}</span>
                    {receiptName ? (
                      <span>{`已上传${receiptSize !== undefined ? ` · ${fileSize(receiptSize)}` : ''}`}</span>
                    ) : null}
                    <FilePicker
                      ref={fileRef}
                      showSelection={false}
                      aria-label="外部回执文件"
                      disabled={!candidate || uploading || resolutionMutation.isPending}
                      onChange={async (event) => {
                        const file = event.target.files?.[0];
                        if (!file) return;
                        setUploading(true);
                        event.target.value = '';
                        try {
                          const uploaded = await uploadReceipt(file, tid);
                          if (!needsReview) setIssue('');
                          form.setFieldsValue({
                            receiptRef: `agent-attachment:${uploaded.id}`,
                            receiptDigest: uploaded.contentDigest
                          });
                          setReceiptName(uploaded.name);
                          setReceiptSize(uploaded.sizeBytes);
                        } catch (error) {
                          setIssue(error instanceof Error ? error.message : '回执上传失败，请重试');
                        } finally {
                          setUploading(false);
                        }
                      }}
                    />
                  </div>
                </Form.Item>
                <Form.Item
                  name="receiptRef"
                  hidden
                  rules={[{ required: true, message: '请上传回执文件' }]}
                >
                  <Input />
                </Form.Item>
                <Form.Item name="receiptDigest" hidden>
                  <Input />
                </Form.Item>
                <Form.Item
                  name="reason"
                  className="execution-monitor-basis"
                  label="核验依据"
                  rules={[
                    { required: true, whitespace: true, message: '请说明核验依据' },
                    { max: 1024, message: '核验依据不能超过 1024 个字符' }
                  ]}
                >
                  <Input.TextArea rows={3} placeholder="填写核验渠道、时间和结论依据" />
                </Form.Item>
              </Form>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}

function statusTagColor(label: string) {
  if (label === '失败') return 'error';
  if (label === '成功') return 'success';
  if (label === '运行中') return 'processing';
  if (['等待授权', '等待回答', '等待他人', '需要人工处理', '取消中'].includes(label))
    return 'warning';
  return 'default';
}

const statusGroups: Record<string, string[]> = {
  queued: ['queued', 'pending'],
  running: ['running', 'waiting', 'suspended'],
  cancelling: ['cancelling', 'canceling'],
  cancelled: ['cancelled', 'canceled']
};

function matchesStatus(row: RunRow, filter: string) {
  const status = cancelPending(row) ? 'cancelling' : row.status;
  return !filter || (statusGroups[filter] ?? [filter]).includes(status);
}

function SavedAttestation({ id, effectId, back }: { id: string; effectId: string; back: string }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const receipt = useSavedAttestation(id, effectId);
  const observation = useManagedWorkflowObservation(id, false);
  const names = useDisplayNames();
  const error = receipt.error || observation.error;
  const workflowName = names.workflow(observation.data?.execution.workflowId);
  const header = (
    <PageHeader
      back={{ label: '返回运行详情', onBack: () => navigate({ pathname, search: back }) }}
      title="核验记录"
      description={workflowName ? `工作流运行 · ${workflowName}` : '工作流运行'}
    />
  );
  if (error)
    return (
      <>
        {header}
        <PagePanel>
          <ContentState
            tone="error"
            title="核验记录读取失败"
            description={error.message}
            actions={
              <Button
                onClick={() => {
                  void receipt.refetch();
                  void observation.refetch();
                }}
              >
                重试
              </Button>
            }
          />
        </PagePanel>
      </>
    );
  if (!receipt.data || !observation.data)
    return (
      <>
        {header}
        <PagePanel>
          <ContentState busy title={interfaceCopy('读取中')} />
        </PagePanel>
      </>
    );
  const { resolution, file } = receipt.data;
  const run = observation.data.execution;
  return (
    <>
      {header}
      <StatusNotice as="div" tone="success">
        <span className="execution-monitor-saved">
          <strong>核验结果已保存</strong>
          <span>已记录结论和回执。本次核验不会重放操作或继续运行。</span>
        </span>
      </StatusNotice>
      <div className="enterprise-detail-grid">
        <PagePanel title="核验结论">
          <FieldGrid
            items={[
              {
                label: '结论',
                value: resolution.outcome === 'confirmed_applied' ? '已确认生效' : '已确认未生效'
              },
              { label: '核验人', value: names.user(resolution.resolvedByUserId) || '未返回' },
              { label: '核验时间', value: formatFullDateTime(resolution.createdAt) },
              {
                label: '回执',
                value: file
                  ? file.name +
                    (file.sizeBytes !== undefined ? ' · ' + fileSize(file.sizeBytes) : '')
                  : resolution.receiptRef
              },
              { label: '依据', value: resolution.reason, wide: true }
            ]}
          />
        </PagePanel>

        <PagePanel title="运行信息">
          <FieldGrid
            columns={1}
            items={[
              { label: '工作流', value: workflowName },
              { label: '执行状态', value: executionStateLabel(run.status) },
              { label: '取消状态', value: cancelFact(run.status, run.cancelRequestedAt) },
              { label: '运行 ID', value: id, copy: true }
            ]}
          />
        </PagePanel>
      </div>
    </>
  );
}

function RunLinkCopy() {
  const [notice, setNotice] = useState('');
  return (
    <>
      {notice && (
        <span className="execution-monitor-copied" role="status">
          {notice}
        </span>
      )}
      <Button
        type="text"
        icon={<Link2 size={14} aria-hidden />}
        onClick={async () => {
          const copied = await copyTextToClipboard(window.location.href);
          setNotice(copied ? '已复制链接' : '无法复制链接');
        }}
      >
        复制链接
      </Button>
    </>
  );
}

function DetailHead({
  back,
  title,
  status,
  description,
  onRefresh,
  refreshing,
  extra
}: {
  back: string;
  title: string;
  status?: string;
  description?: ReactNode;
  onRefresh: () => void;
  refreshing?: boolean;
  extra?: ReactNode;
}) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return (
    <PageHeader
      back={{ label: '返回运行列表', onBack: () => navigate({ pathname, search: back }) }}
      title={title}
      meta={
        status ? (
          <Tag variant="filled" color={statusTagColor(status)}>
            {status}
          </Tag>
        ) : undefined
      }
      description={description}
      actions={
        <>
          {extra}
          <RunLinkCopy />
          <Button
            icon={<RotateCw size={14} aria-hidden />}
            loading={refreshing}
            onClick={onRefresh}
          >
            刷新
          </Button>
        </>
      }
    />
  );
}

function EvidenceCard({
  tone,
  kind,
  title,
  status,
  meta,
  fields
}: {
  tone: string;
  kind: string;
  title: string;
  status?: string;
  meta?: string;
  fields: { label: string; value: string }[];
}) {
  return (
    <article className={`execution-monitor-card is-${tone}`}>
      <div className="execution-monitor-card-main">
        <span>{kind}</span>
        <strong>{title}</strong>
        {status ? <span className="execution-monitor-card-status">{status}</span> : null}
        {meta ? <span className="execution-monitor-card-meta">{meta}</span> : null}
      </div>
      {fields.length > 0 ? (
        <dl>
          {fields.map((field) => (
            <div key={field.label}>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </article>
  );
}

function sessionFailureCopy(failureCode: string | null | undefined, pairs: SessionTracePair[]) {
  const models = pairs.filter((pair) => pair.kind === 'model');
  const kept = pairs.some((pair) => pair.kind === 'tool' || pair.kind === 'agent');
  if (failureCode && /timeout|timed_out/.test(failureCode) && models.length)
    return `模型请求 ${models.length} 的最后一次尝试超时${kept ? '；此前工具与子智能体结果已保留。' : '。'}`;
  const failure = failureCode ? workflowRuns?.workflowFailurePresentation(failureCode) : null;
  return failure?.guidance || '本次运行已失败。';
}

function SessionFailureDetail({
  id,
  back,
  siblings,
  sessionHref
}: {
  id: string;
  back: string;
  siblings: RunRow[];
  sessionHref: (row: Pick<RunRow, 'sessionId' | 'kind' | 'id'>) => string;
}) {
  const { tid } = useAdminRouteQuery();
  const runQuery = useQuery({
    queryKey: ['enterprise-session-run', tid, id],
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) =>
      apiGet<{ items: SessionMonitorRun[] }>('/api/v1/observability/sessions/run-history', {
        query: { tenantId: tid, runId: id },
        signal
      }),
    select: (page) => page.items.find((item) => item.id === id) ?? null
  });
  const run = runQuery.data;
  const eventsQuery = useQuery({
    queryKey: ['enterprise-session-events', tid, run?.sessionId],
    enabled: Boolean(run?.sessionId),
    retry: false,
    gcTime: 0,
    queryFn: ({ signal }) =>
      apiGet<{ title?: string; contentAccess?: boolean; events: MonitorEvent[] }>(
        `/api/v1/observability/sessions/${encodeURIComponent(run!.sessionId)}/events`,
        { query: { tenantId: tid }, signal }
      )
  });
  const { search } = useLocation();
  const navigate = useNavigate();
  const here = search.replace(/^\?/, '');
  const refresh = () => {
    void runQuery.refetch();
    if (run?.sessionId) void eventsQuery.refetch();
  };
  if (runQuery.error || runQuery.isLoading || !run)
    return (
      <>
        <DetailHead
          back={back}
          title="会话运行"
          onRefresh={refresh}
          refreshing={runQuery.isFetching}
        />
        <PagePanel>
          {runQuery.error ? (
            <ContentState
              tone="error"
              title="运行记录读取失败"
              description={runQuery.error.message}
              actions={<Button onClick={() => void runQuery.refetch()}>重试</Button>}
            />
          ) : runQuery.isLoading ? (
            <ContentState busy title={interfaceCopy('读取中')} />
          ) : (
            <ContentState
              title="未找到这次运行"
              description="它不在当前企业的运行记录中，可能已被清理或属于其他企业。"
              actions={<Button onClick={() => navigate({ search: back })}>返回运行列表</Button>}
            />
          )}
        </PagePanel>
      </>
    );
  const status = nativeStatuses[run.status] ?? run.status;
  const row: RunRow = {
    id: run.id,
    kind: 'session',
    title: run.title || run.id,
    status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    revision: run.runtimeRevisionId,
    sessionId: run.sessionId,
    ownerName: run.ownerName,
    ownerEmail: run.ownerEmail,
    round: run.sessionRound,
    attention: run.awaitsAnswer || run.awaitsApproval || status === 'failed',
    awaitsApproval: run.awaitsApproval,
    awaitsAnswer: run.awaitsAnswer
  };
  const events = eventsQuery.data?.events ?? [];
  const trace = buildSessionTrace(events, {
    contentAccess: Boolean(eventsQuery.data?.contentAccess),
    runOrder: [run.id],
    runStatus: new Map([[run.id, run.status]])
  });
  const pairs = trace.runs.find((item) => item.key === run.id)?.pairs ?? [];
  const failure = run.failureCode
    ? workflowRuns?.workflowFailurePresentation(run.failureCode)
    : null;
  const started = dateParts(run.createdAt);
  const later = siblings
    .filter(
      (item) =>
        item.sessionId === run.sessionId &&
        item.id !== run.id &&
        Date.parse(item.createdAt) > Date.parse(run.createdAt) &&
        item.status === 'succeeded'
    )
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0];
  const settled = status === 'succeeded';
  return (
    <>
      <DetailHead
        back={back}
        title={row.title}
        status={listStatus(row)}
        description={[
          versionLine(row),
          row.ownerName || row.ownerEmail || '发起人未返回',
          started ? `${started.stamp} 开始` : '开始时间未返回',
          `历时 ${formatElapsed(elapsedMs(row))}`
        ].join(' · ')}
        onRefresh={refresh}
        refreshing={runQuery.isFetching || eventsQuery.isFetching}
      />
      <div
        className={`execution-monitor-banner${
          status === 'failed' ? '' : settled ? ' is-success' : ' is-warning'
        }`}
      >
        <StateIcon tone={status === 'failed' ? 'error' : settled ? 'success' : 'warning'} />
        <div>
          <strong>
            {status === 'failed' && failure
              ? `失败 · ${failure.title}`
              : cancelPending(row)
                ? '取消中 · 停止尚未确认'
                : listStatus(row)}
          </strong>
          <p>
            {status === 'failed'
              ? sessionFailureCopy(run.failureCode, pairs)
              : row.awaitsApproval || row.awaitsAnswer
                ? `${activityLines(row).reason}。授权与回答由会话发起人在会话中处理，可在会话过程中查看等待的工具授权。`
                : activityLines(row).reason}
          </p>
        </div>
        <Link
          className="execution-monitor-go"
          state={{ monitorRunList: here }}
          to={sessionHref(row)}
        >
          查看会话过程
          <ChevronRight size={14} aria-hidden />
        </Link>
      </div>
      {later ? (
        <StatusNotice as="p" tone="info" className="execution-monitor-note">
          同一会话
          {later.round ? `第 ${later.round} 轮` : '后续一轮'}已成功。当前仍为
          {row.round ? `第 ${row.round} 轮` : '这一轮'}的失败记录。
        </StatusNotice>
      ) : null}
      <div className="enterprise-detail-grid">
        <PagePanel
          title="执行证据"
          description="本轮运行中的模型请求、工具调用与等待，按发生顺序排列。"
        >
          {eventsQuery.error ? (
            <ContentState
              tone="error"
              title="执行证据读取失败"
              description={eventsQuery.error.message}
              actions={<Button onClick={() => void eventsQuery.refetch()}>重试</Button>}
            />
          ) : eventsQuery.isLoading ? (
            <ContentState busy title={interfaceCopy('读取中')} />
          ) : pairs.length ? (
            <div className="execution-monitor-evidence">
              {pairs.map((pair) => (
                <EvidenceCard
                  key={pair.key}
                  tone={cardTone(pair.status ?? '')}
                  kind={pairKinds[pair.kind]}
                  title={pair.title}
                  status={pair.status}
                  meta={pair.at}
                  fields={pair.fields}
                />
              ))}
            </div>
          ) : (
            <ContentState
              title="暂无本轮执行证据"
              description="本轮尚未产生模型请求或工具调用。"
              actions={
                <Link state={{ monitorRunList: here }} to={sessionHref(row)}>
                  查看会话过程
                </Link>
              }
            />
          )}
        </PagePanel>
        <PagePanel title="运行信息">
          <FieldGrid
            columns={1}
            items={[
              { label: '运行类型', value: versionLine(row) },
              { label: '发起人', value: row.ownerName || row.ownerEmail || '未返回' },
              { label: '开始时间', value: formatFullDateTime(run.createdAt) },
              { label: '最近更新', value: formatFullDateTime(run.updatedAt) },
              { label: '历时', value: formatElapsed(elapsedMs(row)) },
              { label: '取消状态', value: cancelFact(status) },
              failure && {
                label: '失败原因',
                value: `${failure.title}（${run.failureCode}）`
              },
              { label: '运行 ID', value: run.id, copy: true },
              { label: '会话 ID', value: run.sessionId, copy: true }
            ]}
          />
        </PagePanel>
      </div>
    </>
  );
}

function WorkflowEvidenceStep({
  title,
  kind,
  status,
  tone,
  meta,
  fields
}: {
  title: string;
  kind: string;
  status: string;
  tone: string;
  meta: string;
  fields: { label: string; value: string }[];
}) {
  return (
    <Disclosure className="workflow-execution-step">
      <Disclosure.Summary>
        <span>{title}</span>
        <span className="workflow-execution-badge" data-tone={tone}>
          {status}
        </span>
      </Disclosure.Summary>
      <FieldGrid
        columns={1}
        items={[
          { label: '类型', value: kind },
          meta && { label: '执行情况', value: meta },
          ...fields
        ]}
      />
    </Disclosure>
  );
}

function WorkflowFailureDetail({
  id,
  back,
  onVerify,
  receiptLink,
  sessionHref
}: {
  id: string;
  back: string;
  onVerify: (id: string) => void;
  receiptLink: (effectId: string) => string;
  sessionHref: (row: Pick<RunRow, 'sessionId' | 'kind' | 'id'>) => string;
}) {
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const observation = useManagedWorkflowObservation(id);
  const navigate = useNavigate();
  const names = useDisplayNames();
  const { tid } = useAdminRouteQuery();
  const { search, pathname } = useLocation();
  const here = search.replace(/^\?/, '');
  if (!observation.data)
    return (
      <>
        <DetailHead
          back={back}
          title="工作流运行"
          onRefresh={() => void observation.refetch()}
          refreshing={observation.isFetching}
        />
        <PagePanel>
          {observation.error ? (
            <ContentState
              tone="error"
              title="运行证据读取失败"
              description={observation.error.message}
              actions={<Button onClick={() => void observation.refetch()}>重试</Button>}
            />
          ) : (
            <ContentState busy title={interfaceCopy('读取中')} />
          )}
        </PagePanel>
      </>
    );
  const { execution, effects = [] } = observation.data;
  if (!workflowActivity) return <UnavailableSurface />;
  const activity = workflowActivity.presentWorkflowActivity(observation.data);
  const pending = effects.filter(pendingEffect);
  const external =
    pending.length > 0 ||
    execution.failureCode === 'effect_outcome_unknown' ||
    execution.failureCode === 'workflow_effect_outcome_unknown';
  const failure = execution.failureCode
    ? workflowRuns?.workflowFailurePresentation(execution.failureCode)
    : null;
  const row: RunRow = {
    id: execution.id,
    kind: 'workflow',
    title: names.workflow(execution.workflowId) || execution.id,
    status: execution.status,
    createdAt: execution.createdAt,
    updatedAt: execution.updatedAt,
    revision: execution.runtimeRevisionId,
    sessionId: execution.sessionId,
    cancelRequestedAt: execution.cancelRequestedAt,
    attention: Boolean(
      execution.attention?.approvals || execution.attention?.questions || pending.length
    ),
    workflow: execution
  };
  const effectByNode = new Map(effects.map((effect) => [effect.nodeRunId, effect]));
  const usedEffects = new Set<string>();
  const canContinue = Boolean(
    execution.runtimeAuthority === 'debug' &&
    execution.attention?.actionable &&
    execution.workflowId &&
    execution.status === 'running'
  );
  const failed = execution.status === 'failed' || execution.status === 'dead_letter';
  const tone =
    external || cancelPending(row) || (!failed && row.attention)
      ? 'warning'
      : failed
        ? 'error'
        : execution.status === 'succeeded'
          ? 'success'
          : 'info';
  const status = external ? '需要处理' : listStatus(row);
  return (
    <div className="enterprise-detail-grid workflow-execution-detail">
      <PagePanel aria-label="执行证据">
        <EnterpriseDetailHeader
          icon={Activity}
          title={row.title}
          meta={
            <Tag variant="filled" color={external ? 'processing' : statusTagColor(status)}>
              {status}
            </Tag>
          }
          description={['工作流运行', sourceLines(row)[0]].join(' · ')}
        />
        {observation.error ? (
          <StatusNotice
            as="div"
            tone="error"
            actions={
              <Button type="text" onClick={() => void observation.refetch()}>
                重试
              </Button>
            }
          >
            刷新失败：{observation.error.message}。以下为上次成功读取的证据。
          </StatusNotice>
        ) : null}
        {!pending.length && (
          <div className={`execution-monitor-banner is-${tone}`}>
            <StateIcon tone={tone} />
            <div>
              <strong>
                {external
                  ? '失败 · 外部结果待核验'
                  : failure && execution.status === 'failed'
                    ? `失败 · ${failure.title}`
                    : cancelPending(row)
                      ? '取消中 · 停止尚未确认'
                      : `${executionStateLabel(execution.status)}${failure ? ` · ${failure.title}` : ''}`}
              </strong>
              <p>
                {external
                  ? '执行已停止，但写入是否生效尚未确认。请先核对外部记录，避免重复写入。'
                  : cancelPending(row)
                    ? '已发送取消请求，停止尚未确认。'
                    : failure?.guidance || activityLines(row).reason}
              </p>
            </div>
          </div>
        )}
        {activity.nodeRows.length || effects.length ? (
          <div className="workflow-execution-steps">
            {activity.nodeRows.map((node) => {
              const effect = effectByNode.get(node.id);
              if (effect) usedEffects.add(effect.id);
              const unknown = effect ? pendingEffect(effect) : false;
              const notStarted = ['pending', 'not_run', 'skipped', 'unrecorded'].includes(
                node.status
              );
              // A sub-workflow node reports its child execution's failure through
              // childFailureCode; the session step list falls back to it, so the
              // evidence panel must not read a failed child as healthy.
              const failureCode = node.failureCode ?? node.childFailureCode;
              const fields = [
                ...(effect?.attestation
                  ? [
                      { label: '核验结论', value: effectLabel(effect) },
                      { label: '依据', value: effect.attestation.reason },
                      // The standalone (node-less) effect branch also shows who
                      // recorded the attestation and when; a node-matched effect
                      // must not drop that same evidence.
                      {
                        label: '记录',
                        value: `${names.user(effect.attestation.decidedBy)} · ${formatFullDateTime(effect.attestation.decidedAt)}`
                      }
                    ]
                  : []),
                ...(unknown
                  ? [
                      {
                        label: '已观察事实',
                        value: '请求已发出，尚未收到可确认的外部回执。'
                      },
                      { label: '写入内容', value: '未返回写入内容' },
                      {
                        label: '核验边界',
                        value: '保存核验结果只更新证据，不自动重放写入或继续运行。'
                      }
                    ]
                  : []),
                ...(notStarted
                  ? [
                      { label: '运行结果', value: '本次运行已停止，未继续执行。' },
                      ...(external
                        ? [
                            {
                              label: '核验边界',
                              value: '保存核验结果只更新证据，不自动重放写入或继续运行。'
                            }
                          ]
                        : [])
                    ]
                  : []),
                ...(failureCode && !unknown
                  ? [
                      {
                        label: '失败',
                        value:
                          workflowRuns?.workflowFailurePresentation(failureCode).title ??
                          failureCode
                      }
                    ]
                  : [])
              ];
              return (
                <WorkflowEvidenceStep
                  key={node.id}
                  tone={cardTone(unknown ? 'unknown' : node.status)}
                  kind={node.kindTitle}
                  title={node.title}
                  status={unknown ? '等待核验' : node.statusLabel}
                  meta={[
                    node.iterationLabel ?? '',
                    node.attemptNumber ? `第 ${node.attemptNumber} 次尝试` : '',
                    node.latencyLabel ?? ''
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  fields={fields}
                />
              );
            })}
            {effects
              .filter((effect) => !usedEffects.has(effect.id))
              .map((effect) => (
                <WorkflowEvidenceStep
                  key={effect.id}
                  tone={cardTone(pendingEffect(effect) ? 'unknown' : effect.status)}
                  kind={effectClassLabel(effect.class)}
                  title={operationName(observation.data, effect)}
                  status={pendingEffect(effect) ? '等待核验' : effectLabel(effect)}
                  meta={`第 ${effect.attemptNumber} 次尝试`}
                  fields={[
                    ...(pendingEffect(effect)
                      ? [{ label: '已观察事实', value: '请求已发出，尚未收到可确认的外部回执。' }]
                      : effect.failureCode
                        ? [
                            {
                              label: '已观察事实',
                              value:
                                workflowRuns?.workflowFailurePresentation(effect.failureCode)
                                  .title ?? effect.failureCode
                            }
                          ]
                        : []),
                    ...(effect.attestation
                      ? [
                          { label: '依据', value: effect.attestation.reason },
                          {
                            label: '记录',
                            value: `${names.user(effect.attestation.decidedBy)} · ${formatFullDateTime(effect.attestation.decidedAt)}`
                          }
                        ]
                      : []),
                    {
                      label: '核验边界',
                      value: '保存核验结果只更新证据，不自动重放写入或继续运行。'
                    }
                  ]}
                />
              ))}
            {pending.map((effect) => (
              <div className="workflow-execution-fact" key={effect.id}>
                <span>{effectClassLabel(effect.class)}</span>
                <strong>{operationName(observation.data, effect)}</strong>
              </div>
            ))}
            {pending.length > 0 && (
              <div className="workflow-execution-fact">
                <span>已观察事实</span>
                <div>
                  <strong>请求已发出，尚未收到可确认的外部回执。</strong>
                  <p role="status" className="workflow-execution-warning">
                    {failed ? '执行失败' : '外部结果待核验'} · 请先核对外部记录，避免重复写入。
                  </p>
                </div>
              </div>
            )}
            {effects.some((effect) => effect.attestation) ? (
              <div className="execution-monitor-actions">
                {effects
                  .filter((effect) => effect.attestation)
                  .map((effect) => (
                    <Link key={effect.id} to={receiptLink(effect.id)}>
                      查看核验记录 · {operationName(observation.data, effect)}
                    </Link>
                  ))}
              </div>
            ) : null}
          </div>
        ) : (
          <ContentState
            title="暂无执行证据"
            description="运行开始执行节点后，节点结果和外部操作会显示在这里。"
          />
        )}
        <footer className="enterprise-detail-actions">
          {execution.sessionId ? (
            <Link
              className="execution-monitor-go"
              state={{ monitorRunList: here }}
              to={sessionHref({ ...row, kind: 'workflow' })}
            >
              查看会话过程
              <ChevronRight size={14} aria-hidden />
            </Link>
          ) : canContinue ? (
            <Link
              className="execution-monitor-go"
              to={rebaseAdminHref(
                workflowEditorPath(tid, execution.workflowId!, {
                  view: 'debug',
                  execution: execution.id
                }),
                pathname
              )}
            >
              继续调试
              <ChevronRight size={14} aria-hidden />
            </Link>
          ) : null}
          <Button onClick={() => navigate({ pathname, search: back })}>返回运行列表</Button>
          {pending.length > 0 ? (
            <Button type="primary" onClick={() => onVerify(id)}>
              核验结果
            </Button>
          ) : null}
        </footer>
      </PagePanel>
      <PagePanel
        title="运行信息"
        extra={
          <Button
            type="text"
            aria-label="状态与标识"
            title="状态与标识"
            aria-expanded={showDetails}
            aria-controls={detailsId}
            icon={<Info size={16} aria-hidden />}
            onClick={() => setShowDetails(!showDetails)}
          />
        }
      >
        <FieldGrid
          columns={1}
          items={[
            { label: '触发方式', value: sourceLines(row)[0] },
            { label: '开始时间', value: formatFullDateTime(execution.createdAt) },
            { label: '执行版本', value: versionLine(row) },
            { label: '历时', value: formatElapsed(elapsedMs(row)) }
          ]}
        />
        <div id={detailsId} hidden={!showDetails} className="workflow-execution-more">
          <FieldGrid
            columns={1}
            items={[
              { label: '最近更新', value: formatFullDateTime(execution.updatedAt) },
              {
                label: '截止时间',
                value: execution.deadline ? (
                  <time dateTime={execution.deadline}>
                    {formatFullDateTime(execution.deadline)}
                  </time>
                ) : null
              },
              { label: '执行状态', value: executionStateLabel(execution.status) },
              {
                label: '取消状态',
                value: cancelFact(execution.status, execution.cancelRequestedAt)
              },
              failure && {
                label: '失败原因',
                value: `${failure.title}（${execution.failureCode}）`
              },
              { label: '运行 ID', value: execution.id, copy: true },
              execution.sessionId && { label: '会话 ID', value: execution.sessionId, copy: true }
            ]}
          />
          <div className="workflow-execution-tools">
            <RunLinkCopy />
            <Button
              icon={<RotateCw size={14} aria-hidden />}
              loading={observation.isFetching}
              onClick={() => void observation.refetch()}
            >
              刷新
            </Button>
          </div>
        </div>
      </PagePanel>
    </div>
  );
}

const MONITOR_PAGE_SIZE = 20;

function WorkflowTrace({
  row,
  observation,
  editorHref,
  detailHref
}: {
  row: RunRow;
  observation: ReturnType<typeof useManagedWorkflowObservation>;
  editorHref?: string;
  detailHref: string;
}) {
  const label = listStatus(row);
  const nodes =
    observation.data && workflowActivity
      ? workflowActivity.presentWorkflowActivity(observation.data).nodeRows
      : [];
  return (
    <PagePanel
      title="执行轨迹"
      className="execution-monitor-trace"
      extra={
        <Tag
          className="execution-monitor-status tenant-list-badge"
          data-tone={statusTagColor(label)}
          variant="filled"
          color={statusTagColor(label)}
        >
          {label}
        </Tag>
      }
    >
      <h3>{row.title}</h3>
      <p className="execution-monitor-sub">
        工作流运行 · {sourceLines(row)[0]} · {formatElapsed(elapsedMs(row))}
      </p>
      {observation.error ? (
        <StatusNotice
          tone="error"
          actions={
            <Button type="text" onClick={() => void observation.refetch()}>
              重试
            </Button>
          }
        >
          执行轨迹读取失败：{observation.error.message}
        </StatusNotice>
      ) : observation.isLoading ? (
        <ContentState busy title="读取执行轨迹" />
      ) : nodes.length ? (
        <ol aria-label="工作流执行节点">
          {nodes.map((node) => {
            const tone = cardTone(node.status);
            const Icon = tone === 'success' ? Check : tone === 'error' ? CircleX : Activity;
            // A sub-workflow node surfaces its child execution's failure through
            // childFailureCode; the session step list falls back to it, so the
            // trace must not show a failed child as healthy.
            const failureCode = node.failureCode ?? node.childFailureCode;
            return (
              <li key={node.id} data-tone={tone}>
                <span className="execution-monitor-marker">
                  <Icon size={15} aria-hidden />
                </span>
                <div>
                  <strong>{node.title}</strong>
                  <p className="execution-monitor-sub">
                    {node.kindTitle} · {node.statusLabel}
                    {node.iterationLabel && ' · ' + node.iterationLabel}
                    {node.attemptNumber > 1 && ` · 第 ${node.attemptNumber} 次尝试`}
                    {failureCode &&
                      ' · ' +
                        (workflowRuns?.workflowFailurePresentation(failureCode).title ??
                          failureCode)}
                  </p>
                </div>
                <span className="execution-monitor-sub">{node.latencyLabel}</span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="execution-monitor-sub">暂无节点执行记录</p>
      )}
      <footer>
        <Link to={editorHref ?? detailHref}>{editorHref ? '查看工作流' : '查看运行详情'}</Link>
      </footer>
    </PagePanel>
  );
}

export default function AgentObservabilityPage() {
  const { tid } = useAdminRouteQuery();
  const compact = Grid.useBreakpoint().lg === false;
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const view = params.get('view') === 'attention' ? 'attention' : 'all';
  const search = params.get('q') ?? '';
  const executionId = params.get('execution');
  const runId = params.get('run');
  const statusFilter = params.get('status') ?? '';
  const sourceFilter = params.get('source') ?? '';
  const period = params.get('period') || '';
  const requestedPage = Math.max(1, Math.trunc(Number(params.get('page'))) || 1);
  const cutoff =
    period === '24h' ? Date.now() - 86400000 : period === '7d' ? Date.now() - 7 * 86400000 : 0;
  const [paused, setPaused] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(false);
  const workflow = useManagedWorkflowPages(!paused && !executionId && !runId);
  const native = useSessionMonitorRuns(tid, !paused && !executionId && !runId);
  const [resolutionExecutionId, setResolutionExecutionId] = useState<string>();
  const names = useDisplayNames();
  const fetching = Boolean(workflow.isFetching || native.isFetching);
  useEffect(() => {
    if (!fetching) setManualRefresh(false);
  }, [fetching]);
  const workflowRows: RunRow[] = (
    workflow.error instanceof ApiError && [401, 403].includes(workflow.error.status)
      ? []
      : workflow.items
  )
    .filter((item) => !tid || item.tenantId === tid)
    .map((item) => ({
      id: item.id,
      kind: 'workflow' as const,
      title: names.workflow(item.workflowId) || item.id,
      status: item.status,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      revision: item.runtimeRevisionId,
      sessionId: item.sessionId,
      cancelRequestedAt: item.cancelRequestedAt,
      reason: item.pendingAttestations
        ? '外部结果待核验'
        : item.attention?.questions
          ? '等待回答'
          : item.attention?.approvals
            ? '等待审批'
            : item.failureCode
              ? (workflowRuns?.workflowFailurePresentation(item.failureCode).title ??
                item.failureCode)
              : undefined,
      attention:
        Boolean(item.pendingAttestations) ||
        item.status === 'failed' ||
        item.status === 'dead_letter' ||
        Boolean(item.attention?.approvals || item.attention?.questions),
      workflow: item
    }));
  const sessionRows: RunRow[] = (
    native.error instanceof ApiError && [401, 403].includes(native.error.status) ? [] : native.items
  ).map((item) => {
    const status = nativeStatuses[item.status] ?? item.status;
    return {
      id: item.id,
      kind: 'session' as const,
      title: item.title || item.id,
      status,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      revision: item.runtimeRevisionId,
      sessionId: item.sessionId,
      ownerName: item.ownerName,
      ownerEmail: item.ownerEmail,
      round: item.sessionRound,
      // The workflow rows name a failure from failureCode; a failed session row
      // carries the same field and must not fall through to 未记录.
      reason: item.failureCode
        ? (workflowRuns?.workflowFailurePresentation(item.failureCode).title ?? item.failureCode)
        : undefined,
      attention: item.awaitsAnswer || item.awaitsApproval || status === 'failed',
      awaitsApproval: item.awaitsApproval,
      awaitsAnswer: item.awaitsAnswer
    };
  });
  const loaded = [...workflowRows, ...sessionRows];
  const keyword = search.trim().toLowerCase();
  const filtered = Boolean(keyword || statusFilter || sourceFilter || period);
  const rows = loaded
    .filter(
      (row) =>
        (view === 'all' || row.attention) &&
        matchesStatus(row, statusFilter) &&
        (!sourceFilter || row.kind === sourceFilter) &&
        (!cutoff || Date.parse(row.createdAt) >= cutoff) &&
        [row.id, row.title, row.sessionId, row.revision, row.ownerName, row.ownerEmail].some(
          (value) => value?.toLowerCase().includes(keyword)
        )
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(rows.length / MONITOR_PAGE_SIZE)));
  const listLoading = workflow.isLoading || native.isLoading;
  const moreAvailable = Boolean(native.hasNextPage || workflow.hasNextPage);
  const counts = {
    running: loaded.filter((row) => matchesStatus(row, 'running')).length,
    attention: loaded.filter((row) => row.attention).length,
    failed: loaded.filter((row) => row.status === 'failed').length
  };
  const update = (values: Record<string, string>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [key, value] of Object.entries(values)) {
          if (value && (key === 'q' || value !== 'all')) next.set(key, value);
          else next.delete(key);
        }
        next.delete('page');
        return next;
      },
      { replace: true }
    );
  const [query, setQuery] = useDebouncedParam(search, (q) => update({ q }));
  const clearFilters = () => update({ q: '', status: '', source: '', period: '' });
  const listSearch = () => {
    const next = new URLSearchParams(params);
    next.delete('execution');
    next.delete('run');
    next.delete('receipt');
    return next.toString();
  };
  const listHref = (values: Record<string, string>) => {
    const next = new URLSearchParams(listSearch());
    for (const key of ['q', 'status', 'source', 'period', 'page', 'view']) next.delete(key);
    for (const [key, value] of Object.entries(values)) next.set(key, value);
    return pathname + '?' + next.toString();
  };
  const sessionHref = (row: Pick<RunRow, 'sessionId' | 'kind' | 'id'>) =>
    rebaseAdminHref(
      '/tenant/session-monitor?' +
        new URLSearchParams({
          tid,
          session: row.sessionId!,
          ...(row.kind === 'session' ? { run: row.id } : {})
        }),
      pathname
    );
  const openSearch = (row: RunRow) => {
    const next = new URLSearchParams(params);
    next.delete('receipt');
    if (row.kind === 'workflow') {
      next.set('execution', row.id);
      next.delete('run');
    } else {
      next.set('run', row.id);
      next.delete('execution');
    }
    return next.toString();
  };
  const receiptSearch = (effectId: string) => {
    const next = new URLSearchParams(params);
    next.delete('run');
    if (executionId) next.set('execution', executionId);
    next.set('receipt', effectId);
    return next.toString();
  };
  const refreshedAt = Math.max(workflow.dataUpdatedAt ?? 0, native.dataUpdatedAt ?? 0);
  const detailKey = executionId || runId || '';
  const rootRef = useRef<HTMLDivElement>(null);
  const [traceSpace, setTraceSpace] = useState(false);
  const [selectedTrace, setSelectedTrace] = useState<string>();
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setTraceSpace(entry.contentRect.width >= 960));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const pageWorkflows = rows
    .slice((page - 1) * MONITOR_PAGE_SIZE, page * MONITOR_PAGE_SIZE)
    .filter((row) => row.kind === 'workflow');
  const traceRow =
    !detailKey && !compact && traceSpace
      ? (pageWorkflows.find((row) => row.id === selectedTrace) ?? pageWorkflows[0])
      : undefined;
  const traceWorkflowId = traceRow?.workflow?.workflowId;
  const trace = useManagedWorkflowObservation(traceRow?.id, !paused);
  const scrollKey = `keeco.run-monitor.scroll:${tid}`;
  const listRestored = useRef(false);
  const showingDetail = useRef(Boolean(detailKey));
  useLayoutEffect(() => {
    showingDetail.current = Boolean(detailKey);
    const scroller = rootRef.current?.closest('.console-page-scroll');
    if (!(scroller instanceof HTMLElement)) return;
    if (detailKey) {
      listRestored.current = false;
      scroller.scrollTop = 0;
      return;
    }
    if (listRestored.current || listLoading) return;
    listRestored.current = true;
    let saved = 0;
    try {
      saved = Number(sessionStorage.getItem(scrollKey)) || 0;
    } catch {
      /* Optional UI persistence. */
    }
    scroller.scrollTop = saved;
  }, [detailKey, listLoading, scrollKey]);
  useEffect(() => {
    const scroller = rootRef.current?.closest('.console-page-scroll');
    if (!(scroller instanceof HTMLElement)) return;
    const remember = () => {
      if (showingDetail.current || !listRestored.current) return;
      try {
        sessionStorage.setItem(scrollKey, String(scroller.scrollTop));
      } catch {
        /* Optional UI persistence. */
      }
    };
    scroller.addEventListener('scroll', remember, { passive: true });
    return () => scroller.removeEventListener('scroll', remember);
  }, [scrollKey]);
  const modal = resolutionExecutionId && (
    <UnknownEffectResolutionModal
      key={tid + resolutionExecutionId}
      executionId={resolutionExecutionId}
      onClose={() => setResolutionExecutionId(undefined)}
      onSettled={(effectId) => {
        const next = new URLSearchParams(listSearch());
        next.set('execution', resolutionExecutionId);
        next.set('receipt', effectId);
        setParams(next);
        setResolutionExecutionId(undefined);
        void workflow.refetch();
      }}
    />
  );
  const detail = executionId ? (
    params.get('receipt') ? (
      <SavedAttestation
        key={tid + executionId + params.get('receipt')}
        id={executionId}
        effectId={params.get('receipt')!}
        back={'?' + listSearch() + (listSearch() ? '&' : '') + 'execution=' + executionId}
      />
    ) : (
      <WorkflowFailureDetail
        id={executionId}
        back={'?' + listSearch()}
        onVerify={setResolutionExecutionId}
        receiptLink={(effectId) => '?' + receiptSearch(effectId)}
        sessionHref={sessionHref}
      />
    )
  ) : runId ? (
    <SessionFailureDetail
      id={runId}
      back={'?' + listSearch()}
      siblings={sessionRows}
      sessionHref={sessionHref}
    />
  ) : null;
  if (detail)
    return (
      <ProPageContainer surface="admin">
        <div ref={rootRef} className="execution-monitor">
          {detail}
          {modal}
        </div>
      </ProPageContainer>
    );
  const rowTitle = (row: RunRow) => (
    <Link className="execution-monitor-title" to={{ pathname, search: openSearch(row) }}>
      {row.title}
    </Link>
  );
  const statusTag = (row: RunRow) => {
    const label = listStatus(row);
    return (
      <Tag
        className="execution-monitor-status tenant-list-badge"
        data-tone={statusTagColor(label)}
        variant="filled"
        color={statusTagColor(label)}
      >
        {label}
      </Tag>
    );
  };
  const showSummary = !!traceRow && !filtersOpen;
  const runningNodes =
    showSummary && trace.data && workflowActivity
      ? workflowActivity
          .presentWorkflowActivity(trace.data)
          .nodeRows.filter((node) => node.status === 'running')
      : [];
  const runTitle = (row: RunRow) =>
    traceRow && row.kind === 'workflow' ? (
      <div className="execution-monitor-select-trace">
        {rowTitle(row)}
        <Button
          type="text"
          size="small"
          aria-label={'查看执行轨迹：' + row.title}
          title="查看执行轨迹"
          aria-pressed={row === traceRow}
          icon={<Route aria-hidden size={16} />}
          onClick={() => setSelectedTrace(row.id)}
        />
      </div>
    ) : (
      rowTitle(row)
    );
  const errors = [
    { key: 'workflow', label: '工作流', source: workflow },
    { key: 'session', label: '会话', source: native }
  ].filter(({ source }) => source.error);
  const partial = moreAvailable || errors.length > 0;
  const scope = partial ? '已加载记录' : '全部记录';
  return (
    <ProPageContainer surface="admin">
      <div ref={rootRef} className="execution-monitor" data-trace={traceRow ? true : undefined}>
        <PageHeader
          title="运行监控"
          description="查看会话与工作流的运行状态，处理失败、等待授权与待核验的运行。"
          actions={
            <RefreshControl
              seconds={5}
              updatedAt={refreshedAt || undefined}
              paused={paused}
              failed={errors.length > 0}
              refreshing={manualRefresh && fetching}
              onTogglePause={() => setPaused(!paused)}
              onRefresh={() => {
                setManualRefresh(true);
                void workflow.refetch();
                void native.refetch();
                if (traceRow) void trace.refetch();
              }}
            />
          }
        />
        <MetricGrid label="运行概况">
          <MetricCard
            label={partial ? '已加载运行' : '全部运行'}
            icon={History}
            loading={listLoading}
            value={loaded.length.toLocaleString()}
            unit="次"
            meta={`会话 ${sessionRows.length} · 工作流 ${workflowRows.length}${moreAvailable ? ' · 还有更早记录' : ''}`}
            to={listHref({})}
          />
          <MetricCard
            label="运行中"
            icon={Play}
            tone="primary"
            loading={listLoading}
            value={counts.running.toLocaleString()}
            unit="次"
            meta={`${scope}中仍在执行或等待的运行`}
            to={listHref({ status: 'running' })}
          />
          <MetricCard
            label="需要处理"
            icon={TriangleAlert}
            tone="primary"
            loading={listLoading}
            value={counts.attention.toLocaleString()}
            unit="次"
            meta={`其中 ${counts.failed.toLocaleString()} 次失败`}
            to={listHref({ view: 'attention' })}
          />
        </MetricGrid>
        <PagePanel
          className="execution-monitor-list"
          flush
          aria-busy={listLoading}
          aria-label="运行记录"
        >
          <div className="execution-monitor-tab-header">
            <ViewTabs
              id="execution-monitor-view"
              panelId="execution-monitor-content"
              label="运行视图"
              appearance="segmented"
              value={view}
              onChange={(value) => update({ view: value })}
              items={[
                { key: 'all', label: '全部运行' },
                {
                  key: 'attention',
                  label: (
                    <span className="execution-monitor-tab">
                      需要处理
                      {counts.attention > 0 && (
                        <span className="execution-monitor-tab-count">{counts.attention}</span>
                      )}
                    </span>
                  )
                }
              ]}
            />
            <Link className="execution-monitor-failures" to={listHref({ status: 'failed' })}>
              查看失败运行
            </Link>
            {!compact && (
              <>
                <Button
                  type="text"
                  aria-expanded={filtersOpen}
                  aria-controls="execution-monitor-filters"
                  title="筛选并查看运行版本和时间"
                  onClick={() => setFiltersOpen(!filtersOpen)}
                >
                  {filtersOpen ? '收起筛选' : filtered ? '筛选中' : '筛选'}
                </Button>
                <PageActionsSlot />
              </>
            )}
          </div>
          <div
            id="execution-monitor-content"
            role="tabpanel"
            aria-labelledby={'execution-monitor-view-' + view + '-tab'}
          >
            <div id="execution-monitor-filters" hidden={!compact && !filtersOpen}>
              <ListToolbar
                className="execution-monitor-filters"
                actions={
                  <UnifiedSearchInput
                    className="execution-monitor-search"
                    aria-label="搜索运行或会话"
                    placeholder="搜索名称、发起人或运行、会话 ID"
                    value={query}
                    onChange={setQuery}
                  />
                }
              >
                <Select
                  className="execution-monitor-select"
                  aria-label="类型"
                  prefix="类型"
                  value={sourceFilter}
                  onChange={(source: string) => update({ source })}
                  options={[
                    { value: '', label: '全部' },
                    { value: 'session', label: '会话' },
                    { value: 'workflow', label: '工作流' }
                  ]}
                />
                <Select
                  className="execution-monitor-select"
                  aria-label="状态"
                  prefix="状态"
                  value={statusFilter}
                  onChange={(status: string) => update({ status })}
                  options={[
                    { value: '', label: '全部' },
                    { value: 'queued', label: '排队中' },
                    { value: 'running', label: '运行中' },
                    { value: 'cancelling', label: '取消中' },
                    { value: 'cancelled', label: '已取消' },
                    { value: 'succeeded', label: '成功' },
                    { value: 'failed', label: '失败' },
                    { value: 'dead_letter', label: '需要人工处理' }
                  ]}
                />
                <Select
                  className="execution-monitor-select"
                  data-size="wide"
                  aria-label="开始时间"
                  prefix="开始"
                  value={period}
                  onChange={(value: string) => update({ period: value })}
                  options={[
                    { value: '', label: '全部时间' },
                    { value: '24h', label: '最近 24 小时' },
                    { value: '7d', label: '最近 7 天' }
                  ]}
                />
                {filtered && (
                  <Button type="text" onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
              </ListToolbar>
            </div>
            {errors.map(({ key, label, source }) => (
              <StatusNotice
                key={key}
                as="div"
                tone="error"
                className="execution-monitor-notice"
                actions={
                  <Button
                    type="text"
                    onClick={() =>
                      void (source.isFetchNextPageError ? source.fetchNextPage() : source.refetch())
                    }
                  >
                    重试
                  </Button>
                }
              >
                {label + '运行读取失败'}：{source.error!.message}
              </StatusNotice>
            ))}
            {!listLoading && rows.length === 0 ? (
              errors.length > 0 && loaded.length === 0 ? (
                <ContentState
                  title="当前没有可显示的运行"
                  description="运行记录读取失败，请按上方提示重试。"
                />
              ) : filtered ? (
                <ContentState
                  title="没有匹配的运行"
                  description={
                    moreAvailable
                      ? '已加载记录中没有匹配项，可清除筛选或加载更早的记录。'
                      : '调整或清除筛选条件后再查看。'
                  }
                  actions={<Button onClick={clearFilters}>清除筛选</Button>}
                />
              ) : view === 'attention' ? (
                <ContentState
                  title="没有需要处理的运行"
                  description={
                    moreAvailable
                      ? '已加载记录中没有失败、等待或待核验的运行。'
                      : '当前没有失败、等待或待核验的运行。'
                  }
                  actions={<Button onClick={() => update({ view: 'all' })}>查看全部运行</Button>}
                />
              ) : (
                <ContentState
                  title="暂无运行记录"
                  description="成员发起会话或工作流开始执行后，运行会显示在这里。"
                />
              )
            ) : (
              <Table<RunRow>
                rowKey={(row) => row.kind + ':' + row.id}
                size="middle"
                dataSource={rows}
                loading={listLoading}
                scroll={compact || traceRow ? undefined : { x: 'max-content' }}
                tableLayout={traceRow ? 'fixed' : undefined}
                showHeader={!compact}
                rowClassName={(row) =>
                  row === traceRow ? 'execution-monitor-row is-previewed' : 'execution-monitor-row'
                }
                onRow={(row) => ({
                  onClick: (event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest('a,button')) return;
                    navigate({ pathname, search: openSearch(row) });
                  }
                })}
                pagination={{
                  className: 'execution-monitor-pagination',
                  current: page,
                  pageSize: MONITOR_PAGE_SIZE,
                  hideOnSinglePage: true,
                  showSizeChanger: false,
                  onChange: (next) =>
                    setParams(
                      (current) => {
                        const q = new URLSearchParams(current);
                        q.set('page', String(next));
                        return q;
                      },
                      { replace: true }
                    )
                }}
                columns={
                  compact
                    ? [
                        {
                          title: '运行',
                          render: (_, row) => {
                            const activity = activityLines(row);
                            const started = dateParts(row.createdAt);
                            return (
                              <div className="execution-monitor-record">
                                <div>
                                  {rowTitle(row)} · {versionLine(row)}
                                </div>
                                <span>
                                  {statusTag(row)} {activity.node} · {activity.reason}
                                </span>
                                <span>
                                  {sourceLines(row).join(' · ')} · 历时{' '}
                                  {formatElapsed(elapsedMs(row))} {phaseNote(row)}
                                </span>
                                <span>
                                  {started ? started.stamp : '开始时间未返回'} · {timeNote(row)}
                                </span>
                              </div>
                            );
                          }
                        }
                      ]
                    : showSummary
                      ? [
                          {
                            title: '运行名称',
                            width: '29%',
                            render: (_, row) => (
                              <div
                                className="execution-monitor-cell"
                                title={[
                                  versionLine(row),
                                  dateParts(row.createdAt)?.stamp,
                                  timeNote(row)
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              >
                                {runTitle(row)}
                              </div>
                            )
                          },
                          {
                            title: '发起来源',
                            width: '12%',
                            render: (_, row) => sourceLines(row)[0]
                          },
                          {
                            title: '当前节点或原因',
                            width: '24.5%',
                            render: (_, row) => {
                              const { node, reason } = activityLines(row);
                              if (row === traceRow && runningNodes.length)
                                return runningNodes.map((entry) => entry.title).join('、');
                              return (
                                <span title={reason}>
                                  {node === '当前步骤' || needsVerification(row) ? reason : node}
                                </span>
                              );
                            }
                          },
                          {
                            title: '历时',
                            width: '13.5%',
                            render: (_, row) => (
                              <span title={phaseNote(row)}>{formatElapsed(elapsedMs(row))}</span>
                            )
                          },
                          { title: '状态', render: (_, row) => statusTag(row) }
                        ]
                      : [
                          {
                            title: '运行 / 版本',
                            width: traceRow ? '24%' : undefined,
                            render: (_, row) => (
                              <div className="execution-monitor-cell">
                                {runTitle(row)}
                                <span className="execution-monitor-sub">{versionLine(row)}</span>
                              </div>
                            )
                          },
                          {
                            title: '状态',
                            width: traceRow ? '13%' : undefined,
                            render: (_, row) => statusTag(row)
                          },
                          {
                            title: '当前节点 / 原因',
                            width: traceRow ? '17%' : undefined,
                            render: (_, row) => {
                              const activity = activityLines(row);
                              return (
                                <div className="execution-monitor-cell">
                                  <span>{activity.node}</span>
                                  <span className="execution-monitor-sub">{activity.reason}</span>
                                </div>
                              );
                            }
                          },
                          {
                            title: '发起来源',
                            width: traceRow ? '14%' : undefined,
                            render: (_, row) => (
                              <div className="execution-monitor-cell">
                                {sourceLines(row).map((line, index) => (
                                  <span
                                    key={line}
                                    className={index ? 'execution-monitor-sub' : undefined}
                                  >
                                    {line}
                                  </span>
                                ))}
                              </div>
                            )
                          },
                          {
                            title: traceRow
                              ? `时间（${zoneLabel()}）`
                              : `开始 / 最近更新（${zoneLabel()}）`,
                            width: traceRow ? '19%' : undefined,
                            render: (_, row) => {
                              const started = dateParts(row.createdAt);
                              return (
                                <div className="execution-monitor-cell">
                                  <time>{started ? started.stamp : '未返回'}</time>
                                  <span className="execution-monitor-sub">{timeNote(row)}</span>
                                </div>
                              );
                            }
                          },
                          {
                            title: '历时',
                            render: (_, row) => (
                              <div className="execution-monitor-cell">
                                <span>{formatElapsed(elapsedMs(row))}</span>
                                <span className="execution-monitor-sub">{phaseNote(row)}</span>
                              </div>
                            )
                          }
                        ]
                }
              />
            )}
            <footer className="execution-monitor-footer">
              <span>
                {listLoading
                  ? ''
                  : moreAvailable
                    ? `已加载 ${loaded.length} 条，显示 ${rows.length} 条`
                    : view === 'attention'
                      ? `已显示当前查询中需要处理的全部 ${rows.length} 条记录`
                      : `当前显示 ${rows.length} 条记录`}
              </span>
              {moreAvailable && (
                <Button
                  loading={native.isFetchingNextPage || workflow.isFetchingNextPage}
                  onClick={() => {
                    if (native.hasNextPage) void native.fetchNextPage();
                    if (workflow.hasNextPage) void workflow.fetchNextPage();
                  }}
                >
                  加载更多
                </Button>
              )}
            </footer>
          </div>
        </PagePanel>
        {traceRow && (
          <WorkflowTrace
            row={traceRow}
            observation={trace}
            detailHref={'?' + openSearch(traceRow)}
            editorHref={
              traceWorkflowId && names.hasWorkflow(traceWorkflowId)
                ? rebaseAdminHref(workflowEditorPath(tid, traceWorkflowId), pathname)
                : undefined
            }
          />
        )}
        {modal}
      </div>
    </ProPageContainer>
  );
}
