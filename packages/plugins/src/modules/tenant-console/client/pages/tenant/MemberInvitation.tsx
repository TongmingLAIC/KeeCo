import { useId, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button, Input, Modal, Select } from '@keeco/components/basic';
import { EnterpriseInviteDialog } from '@keeco/plugins/connections/client/EnterpriseInviteDialog';
import { useCan } from '@keeco/shared/auth';
import { formatTeamPath } from '@keeco/shared/domain';
import type { TeamGovernanceNode } from '@keeco/shared/api';
import { useRoleGovernance } from '@keeco/shared/hooks';

export function MemberInvitation({
  enterpriseName,
  teams,
  onCancel
}: {
  enterpriseName: string;
  teams: TeamGovernanceNode[];
  onCancel(): void;
}) {
  const id = useId();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('member');
  const [team, setTeam] = useState<string>();
  const [invitation, setInvitation] = useState<{
    email: string;
    role: string;
    team?: string;
  } | null>();
  const canAssignTeam = useCan('team.manage');
  const catalog = useRoleGovernance({ enabled: invitation === undefined });
  if (invitation !== undefined) {
    return (
      <EnterpriseInviteDialog
        open
        enterpriseName={enterpriseName}
        emailDraft={invitation ?? undefined}
        onCancel={onCancel}
      />
    );
  }
  const roles = [
    { value: 'member', label: '普通成员' },
    ...(catalog.data?.roles ?? [])
      .filter((r) =>
        ['tenant_admin', 'api_admin', 'model_admin', 'usage_admin', 'team_owner'].includes(r.code)
      )
      .map((r) => ({ value: r.code, label: r.name }))
  ];
  const teamOptions = canAssignTeam
    ? teams
        .filter((t) => t.status === 'active')
        .map((t) => ({
          value: t.id,
          label: formatTeamPath(teams, t.id, t.name)
        }))
    : [];
  const selectedRole = roles.find((r) => r.value === role);
  const selectedTeam = teamOptions.find((t) => t.value === team);
  return (
    <Modal
      title="邀请成员"
      open
      className="member-invite-dialog"
      classNames={{
        mask: 'enterprise-creation-backdrop',
        header: 'member-invite-header',
        title: 'member-invite-title',
        close: 'member-invite-close',
        container: 'member-invite-panel'
      }}
      overlaySize="standard"
      onCancel={onCancel}
      footer={null}
    >
      <form
        className="member-invite-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!email.trim() || !selectedRole || (team && !selectedTeam)) return;
          setInvitation({
            email: email.trim(),
            role: selectedRole.label,
            team: selectedTeam?.label
          });
        }}
      >
        <p>为{enterpriseName}邀请成员。请在邮件应用中确认收件人并发送邀请。</p>
        <div>
          <label htmlFor={id + '-email'}>成员邮箱</label>
          <Input
            size="large"
            className="member-invite-control"
            id={id + '-email'}
            type="email"
            required
            maxLength={254}
            placeholder="lin@example.org"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <div>
          <label htmlFor={id + '-role'}>企业角色</label>
          <Select
            size="large"
            className="member-invite-control"
            id={id + '-role'}
            aria-label="企业角色"
            value={role}
            options={roles}
            onChange={setRole}
            loading={catalog.isLoading}
          />
          {catalog.error && (
            <Button type="link" onClick={() => void catalog.refetch()}>
              重新读取角色
            </Button>
          )}
        </div>
        <div>
          <label htmlFor={id + '-team'}>所属团队</label>
          <Select
            size="large"
            className="member-invite-control"
            id={id + '-team'}
            aria-label="所属团队"
            allowClear
            placeholder="加入后分配"
            disabled={!teamOptions.length}
            showSearch={{ optionFilterProp: 'label' }}
            value={team}
            options={teamOptions}
            onChange={setTeam}
          />
        </div>
        <p>
          <ShieldCheck size={19} aria-hidden />
          角色和团队仅写入邀请邮件，审核通过后由管理员分配。
        </p>
        <footer>
          <Button type="link" inline onClick={() => setInvitation(null)}>
            仅生成链接
          </Button>
          <Button color="primary" variant="filled" onClick={onCancel}>
            取消
          </Button>
          <Button
            type="primary"
            htmlType="submit"
            disabled={!selectedRole || (!!team && !selectedTeam)}
          >
            生成邮件邀请
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
