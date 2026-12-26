import { SessionActionCard } from '@keeco/components/advanced/SessionActionCard';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import {
  ToolApprovalDetails,
  toolApprovalTitle
} from '@keeco/components/advanced/ToolApprovalDetails';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { apiGet, apiCommand } from '@keeco/shared/api';
import { Button } from '@keeco/components/basic/Controls';

type Approval = {
  runId: string;
  callId: string;
  capability: string;
  arguments: Record<string, unknown>;
  requestDigest: string;
};
/** Authoring shares the existing run approval endpoint and exact request digest. */
export function AuthoringToolApprovals({
  sessionId,
  enabled
}: {
  sessionId: string;
  enabled: boolean;
}) {
  useInterfaceLanguage();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const query = useQuery({
    queryKey: ['authoring-tool-approvals', sessionId],
    queryFn: () =>
      apiGet<{ approvals: Approval[] }>(
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/authoring-tool-approvals`
      ),
    enabled,
    refetchInterval: enabled ? 1000 : false
  });
  const decide = async (approval: Approval, decision: 'approved' | 'rejected') => {
    if (busy) return;
    setBusy(approval.callId);
    setError(undefined);
    try {
      await apiCommand(
        `/api/v1/runs/${encodeURIComponent(approval.runId)}/approvals/${encodeURIComponent(approval.callId)}`,
        { requestDigest: approval.requestDigest, decision }
      );
      await query.refetch();
    } catch (cause) {
      const raw = cause instanceof Error ? cause.message.trim() : '';
      setError(raw && /[\u4e00-\u9fff]/u.test(raw) ? raw : interfaceCopy('操作失败，请重试。'));
    } finally {
      setBusy(undefined);
    }
  };
  if (!enabled) return null;
  if (query.error)
    return (
      <StatusNotice as="p" tone="error" role="alert">
        {interfaceCopy('工具授权读取失败，请刷新后重试。')}
        <Button type="text" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {interfaceCopy('重试')}
        </Button>
      </StatusNotice>
    );
  if (!query.data?.approvals.length) return null;
  return (
    <section aria-label={interfaceCopy('创建与优化的工具授权')}>
      {query.data.approvals.map((approval) => (
        <SessionActionCard
          key={approval.runId + ':' + approval.callId + ':' + approval.requestDigest}
          provider={interfaceCopy('KeeCo 创作')}
          title={interfaceCopy('工具授权')}
          status={interfaceCopy(busy === approval.callId ? '正在处理…' : '待确认')}
          fields={[{ label: interfaceCopy('工具'), value: toolApprovalTitle(approval.capability) }]}
          actions={
            <>
              <Button
                className="keeco-decision-cancel"
                disabled={Boolean(busy)}
                onClick={() => void decide(approval, 'rejected')}
              >
                {interfaceCopy('拒绝')}
              </Button>
              <Button
                type="primary"
                disabled={Boolean(busy)}
                onClick={() => void decide(approval, 'approved')}
              >
                {interfaceCopy('允许本次操作')}
              </Button>
            </>
          }
        >
          <ToolApprovalDetails
            tool={approval.capability}
            input={approval.arguments}
            previewLabel={interfaceCopy('操作参数')}
          />
        </SessionActionCard>
      ))}
      {error && (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      )}
    </section>
  );
}
