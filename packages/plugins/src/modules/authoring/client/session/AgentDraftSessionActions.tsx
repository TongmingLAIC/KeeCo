import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, Modal } from '@keeco/components/basic';
import { useCurrentUser } from '@keeco/shared/auth';
import { useManagementScopes } from '@keeco/shared/auth/useManagementScopes';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { SessionItemView } from '@keeco/contracts';
import type { SessionPanelHost } from '@keeco/shared/pluginUI/sessionPanels';

export function AgentDraftSessionActions({
  sessionId,
  target,
  items
}: {
  sessionId: string;
  target: NonNullable<NonNullable<SessionPanelHost['session']>['agentDraftTarget']>;
  items: SessionItemView[];
}) {
  const navigate = useNavigate();
  const { scopes } = useManagementScopes(useCurrentUser());
  const canOpenStudio =
    !!target.tenantId && scopes.some((scope) => scope.tenantId === target.tenantId);
  const [briefOpen, setBriefOpen] = useState(false);
  const latest = items.findLast(
    (item) =>
      item.kind === 'agent_message' &&
      typeof (item.payload as { text?: unknown } | null)?.text === 'string'
  );
  const text = (latest?.payload as { text?: string } | undefined)?.text;
  const path =
    '/console/agent/studio?' +
    new URLSearchParams({ tid: target.tenantId, id: target.agentId }).toString();
  let brief: string;
  try {
    const stored = sessionStorage.getItem(`keeco:agent-draft-brief:${sessionId}`);
    const parsed = stored
      ? (JSON.parse(stored) as { draft?: string; excerpts?: string[] })
      : undefined;
    brief = [parsed?.draft ? `当前草稿\n${parsed.draft}` : '', ...(parsed?.excerpts ?? [])]
      .filter(Boolean)
      .join('\n\n');
  } catch {
    brief = '';
  }
  return (
    <div className="keeco-agent-draft-actions">
      <span>{interfaceCopy('草稿修订 {{v0}}', { v0: target.version })} · 当前企业资源</span>
      {brief ? (
        <Button type="text" onClick={() => setBriefOpen(true)}>
          {interfaceCopy('查看附带内容')}
        </Button>
      ) : null}
      {canOpenStudio && (
        <>
          <span>{interfaceCopy('核对后写入草稿，发布需另行确认。')}</span>
          <Button type="text" onClick={() => navigate(path)}>
            {interfaceCopy('返回智能体')}
          </Button>
          <Button
            type="text"
            onClick={() =>
              navigate(path, { state: { draftReview: { ...target, sessionId, text } } })
            }
          >
            {interfaceCopy('核对草稿修改')}
          </Button>
        </>
      )}
      <Modal
        open={briefOpen}
        title="附带内容"
        overlaySize="form"
        footer={null}
        onCancel={() => setBriefOpen(false)}
      >
        <p className="keeco-agent-draft-brief">{brief}</p>
      </Modal>
    </div>
  );
}
