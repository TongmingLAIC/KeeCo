import { RecordOverlayTitle } from '../RecordOverlayTitle';
import { Building2 } from 'lucide-react';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import {
  Alert,
  App,
  Button,
  ContentState,
  Drawer,
  Form,
  FormActions,
  Select,
  Space,
  Tag,
  TreeSelect
} from '@keeco/components/basic';
import { DetailSection, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { resolveCommunicationLogo } from '@keeco/shared/brandLogos';
import { FileSpreadsheet, Network } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import {
  ApiError,
  apiOrgValidationIssues,
  apiProblemCode,
  localizedApiErrorMessage,
  type EnterpriseAuthSettings,
  type OrgProblemIssue,
  type OrgSyncResult,
  type OrgSyncStrategy,
  type TeamGovernanceNode
} from '@keeco/shared/api';
import { useCan } from '@keeco/shared/auth';
import {
  useApplyOrgSync,
  useEnterpriseAuthSettings,
  usePreviewOrgSync,
  useTeams
} from '@keeco/shared/hooks';
import { buildTeamTree, type TeamTreeNode } from '@keeco/shared/domain';

/** Only the Feishu directory reader is composed on the server; other sources answer 501/503. */
const SYNC_PROVIDER = 'feishu';

const isFeishuReady = (settings: EnterpriseAuthSettings[]) =>
  settings.some(
    (item) => item.orgSyncProvider === SYNC_PROVIDER && item.enabled && item.corpId?.trim()
  );

interface TargetTeamOption {
  value: string;
  label: string;
  children?: TargetTeamOption[];
}

interface OrgSyncPreview {
  digest: string;
  summary: OrgSyncResult['summary'];
}

/**
 * 组织同步抽屉：供团队与成员页使用。
 * 飞书通讯录 → 预览差异 → 执行同步，执行成功后由调用方刷新团队与成员。
 */
export function OrgSyncDrawer({
  open,
  initialTarget,
  onClose,
  onApplied
}: {
  open: boolean;
  initialTarget?: string | undefined;
  onClose: () => void;
  onApplied: (summary: OrgSyncResult['summary'], target: string) => void;
}) {
  const { t } = useTranslation();
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const navigate = useNavigate();

  const canManage = useCan('user.create');
  const settingsQuery = useEnterpriseAuthSettings({ enabled: open });
  const teamsQuery = useTeams({ enabled: open });

  const settings: EnterpriseAuthSettings[] = settingsQuery.data ?? [];
  const feishuReady = isFeishuReady(settings);
  const loading = settingsQuery.isLoading || teamsQuery.isLoading;
  const configureFeishu = () =>
    navigate(
      rebaseAdminHref(
        tenantRoute(tid, 'enterprise-integration', { section: 'identity', provider: 'feishu' }),
        pathname
      )
    );

  return (
    <Drawer
      title={
        <RecordOverlayTitle icon={Building2}>
          {t('settings.enterprise.orgSyncTitle')}
        </RecordOverlayTitle>
      }
      overlaySize="standard"
      open={open}
      onClose={onClose}
      destroyOnHidden
    >
      {settingsQuery.isError || teamsQuery.isError ? (
        <ContentState
          tone="error"
          title="同步来源或团队读取失败"
          actions={
            <Button
              onClick={() => {
                void settingsQuery.refetch();
                void teamsQuery.refetch();
              }}
            >
              重试
            </Button>
          }
        />
      ) : (
        <div className="org-sync-body">
          <SyncSources feishuReady={feishuReady} loading={loading} />
          {loading ? null : feishuReady ? (
            <OrgSyncForm
              canManage={canManage}
              initialTarget={initialTarget ?? ''}
              teams={teamsQuery.data ?? []}
              onApplied={onApplied}
              onClose={onClose}
            />
          ) : (
            <ContentState
              icon={<Network size={32} aria-hidden />}
              title="没有可用的同步来源"
              description="启用飞书企业绑定并填写企业标识后，即可在这里预览并同步飞书通讯录。"
              actions={
                canManage && (
                  <Button type="primary" onClick={configureFeishu}>
                    在企业集成中配置飞书
                  </Button>
                )
              }
            />
          )}
        </div>
      )}
    </Drawer>
  );
}

function SyncSources({ feishuReady, loading }: { feishuReady: boolean; loading: boolean }) {
  const rows: Array<{
    key: string;
    icon: ReactNode;
    name: string;
    status: ReactNode;
    detail: string;
  }> = [
    {
      key: 'feishu',
      icon: <BrandLogoAvatar logo={resolveCommunicationLogo('feishu')} size={20} />,
      name: '飞书通讯录',
      status: loading ? null : (
        <Tag bordered={false} color={feishuReady ? 'success' : 'default'}>
          {feishuReady ? '可用' : '未配置'}
        </Tag>
      ),
      detail: feishuReady ? '按飞书部门与成员在线同步。' : '需要先在企业集成中启用飞书企业绑定。'
    },
    {
      key: 'dingtalk',
      icon: <BrandLogoAvatar logo={resolveCommunicationLogo('dingtalk')} size={20} />,
      name: '钉钉通讯录',
      status: (
        <Tag bordered={false} color="default">
          暂不可用
        </Tag>
      ),
      detail: '当前部署未接入钉钉通讯录读取，无法预览或同步。'
    },
    {
      key: 'excel',
      icon: <FileSpreadsheet size={16} aria-hidden />,
      name: 'Excel 导入',
      status: (
        <Tag bordered={false} color="default">
          暂不可用
        </Tag>
      ),
      detail: '当前部署未开放工作簿导入。'
    }
  ];
  return (
    <DetailSection title="同步来源">
      <ul className="org-sync-sources" aria-label="同步来源">
        {rows.map((row) => (
          <li key={row.key} data-disabled={row.key !== 'feishu' || !feishuReady || undefined}>
            <span className="org-sync-source-icon">{row.icon}</span>
            <span className="org-sync-source-text">
              <strong>{row.name}</strong>
              <small>{row.detail}</small>
            </span>
            {row.status}
          </li>
        ))}
      </ul>
    </DetailSection>
  );
}

function OrgSyncForm({
  canManage,
  initialTarget,
  teams,
  onApplied,
  onClose
}: {
  canManage: boolean;
  initialTarget: string;
  teams: TeamGovernanceNode[];
  onApplied: (summary: OrgSyncResult['summary'], target: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [applied, setApplied] = useState<OrgSyncResult | null>(null);
  const { message, modal } = App.useApp();
  const provider = SYNC_PROVIDER;
  const [strategy, setStrategy] = useState<OrgSyncStrategy>('merge');
  const [targetTeamId, setTargetTeamId] = useState(initialTarget);
  const [preview, setPreview] = useState<OrgSyncPreview | null>(null);
  const [issues, setIssues] = useState<OrgProblemIssue[]>([]);
  const previewOrg = usePreviewOrgSync();
  const applyOrg = useApplyOrgSync();

  const pageDraft = useManagementFormDraft(true, applyOrg.isPending);
  const targetOptions = useMemo(() => {
    const toOption = (node: TeamTreeNode): TargetTeamOption => ({
      value: node.id,
      label: node.name,
      children: (node.children ?? []).map(toOption)
    });
    return [
      { value: '', label: t('settings.enterprise.orgTargetRoot') },
      ...buildTeamTree(teams).map(toOption)
    ];
  }, [teams, t]);

  const resetResult = () => {
    pageDraft.changed();
    setPreview(null);
    setApplied(null);
    setIssues([]);
  };

  const handlePreview = async () => {
    try {
      const result = await previewOrg.mutateAsync({ provider, strategy, targetTeamId });
      setIssues([]);
      setPreview({ digest: result.snapshotDigest ?? '', summary: result.summary });
    } catch (error) {
      setPreview(null);
      setIssues(apiOrgValidationIssues(error));
      message.error(localizedApiErrorMessage(error, t, t('settings.enterprise.orgSyncFailed')));
    }
  };

  const handleApply = async () => {
    const execute = async () => {
      try {
        const result = await applyOrg.mutateAsync({
          provider,
          strategy,
          confirmReplace: strategy === 'replace',
          snapshotDigest: preview?.digest ?? '',
          targetTeamId
        });
        setPreview(null);
        setIssues([]);
        setApplied(result);
        pageDraft.saved(() => onApplied(result.summary, targetTeamId));
      } catch (error) {
        setIssues(apiOrgValidationIssues(error));
        message.error(localizedApiErrorMessage(error, t, t('settings.enterprise.orgSyncFailed')));
        if (
          error instanceof ApiError &&
          [
            'replacement_preview_changed',
            'replacement_preview_required',
            'snapshot_conflict'
          ].includes(apiProblemCode(error) ?? '')
        ) {
          setPreview(null);
          return;
        }
        if (strategy === 'replace') throw error;
      }
    };
    if (strategy === 'replace') {
      modal.confirm({
        title: t('settings.enterprise.orgReplaceConfirmTitle'),
        content: t('settings.enterprise.orgOnlineReplaceConfirmDesc'),
        okText: t('settings.enterprise.orgApply'),
        okButtonProps: { danger: true },
        onOk: execute
      });
      return;
    }
    await execute();
  };

  const previewDisabled = !canManage || previewOrg.isPending || applyOrg.isPending;
  const applyDisabled = !canManage || !preview || previewOrg.isPending || applyOrg.isPending;

  return (
    <DetailSection title={preview ? '组织变更预览' : '同步范围'}>
      {preview ? (
        <Alert
          type="success"
          showIcon
          title={t('settings.enterprise.orgPreviewReady')}
          description={
            <div className="org-sync-preview">
              <PreviewSummary summary={preview.summary} receipt />
            </div>
          }
        />
      ) : null}
      <Form
        layout="horizontal"
        labelAlign="left"
        colon={false}
        labelCol={{ xs: { span: 24 }, sm: { span: 7 } }}
        wrapperCol={{ xs: { span: 24 }, sm: { span: 17 } }}
        disabled={previewDisabled}
        className="org-sync-form"
      >
        <Form.Item
          label={t('settings.enterprise.orgTargetLabel')}
          extra={t('settings.enterprise.orgTargetHint')}
        >
          <TreeSelect<string>
            aria-label={t('settings.enterprise.orgTargetLabel')}
            value={targetTeamId}
            onChange={(value) => {
              setTargetTeamId(value ?? '');
              resetResult();
            }}
            treeData={targetOptions}
            treeDefaultExpandAll
            showSearch
            treeNodeFilterProp="label"
            allowClear
            placeholder={t('settings.enterprise.orgTargetRoot')}
          />
        </Form.Item>
        <Form.Item
          label={t('settings.enterprise.orgStrategyLabel')}
          extra={t('settings.enterprise.orgOnlineStrategyHint')}
        >
          <Select<OrgSyncStrategy>
            aria-label={t('settings.enterprise.orgStrategyLabel')}
            value={strategy}
            onChange={(value) => {
              setStrategy(value);
              resetResult();
            }}
            options={[
              { value: 'merge', label: t('settings.enterprise.orgMerge') },
              { value: 'replace', label: t('settings.enterprise.orgReplace') }
            ]}
          />
        </Form.Item>
      </Form>
      <FormActions sticky className="org-sync-actions">
        <Button onClick={onClose} disabled={applyOrg.isPending}>
          取消
        </Button>
        <Button
          variant={preview ? 'outlined' : 'solid'}
          color={preview ? 'default' : 'primary'}
          disabled={previewDisabled}
          onClick={() => void handlePreview()}
        >
          {t('settings.enterprise.orgPreview')}
        </Button>
        <Button
          type={preview ? 'primary' : 'default'}
          danger={strategy === 'replace'}
          disabled={applyDisabled}
          onClick={() => void handleApply()}
        >
          {t('settings.enterprise.orgApply')}
        </Button>
      </FormActions>
      {applied ? (
        <Alert
          type="success"
          showIcon
          title={formatOrgSummary(t, applied)}
          description={<PreviewSummary summary={applied.summary} />}
          action={<Button onClick={onClose}>完成</Button>}
        />
      ) : null}
      {issues.length > 0 ? (
        <Alert
          type="error"
          showIcon
          title={t('settings.enterprise.orgSyncInvalid')}
          description={
            <Space direction="vertical" size={4}>
              {issues.slice(0, 8).map((issue, index) => (
                <span key={`${issue.path}-${index}`}>{issue.message}</span>
              ))}
            </Space>
          }
        />
      ) : null}
    </DetailSection>
  );
}

/** 预览差异分项统计：只展示本次实际发生的变更。 */
export function PreviewSummary({
  summary,
  receipt = false
}: {
  summary: OrgSyncResult['summary'];
  receipt?: boolean;
}) {
  const { t } = useTranslation();
  const entries: Array<[string, number | undefined, string]> = [
    ['orgStatDepartmentsCreated', summary.departmentsCreated, '个'],
    ['orgStatDepartmentsUpdated', summary.departmentsUpdated, '个'],
    ['orgStatDepartmentsDisabled', summary.departmentsDisabled, '个'],
    ['orgStatUsersCreated', summary.usersCreated, '人'],
    ['orgStatUsersUpdated', summary.usersUpdated, '人'],
    ['orgStatUsersDisabled', summary.usersDisabled, '人'],
    ['orgStatMemberships', summary.membershipsUpserted, '条'],
    ['orgStatMembershipsRemoved', summary.membershipsRemoved, '条'],
    ['orgStatRoles', summary.rolesUpserted, '个'],
    ['orgStatAssignments', summary.assignmentsUpserted, '条']
  ];
  const changed = entries.filter(([, value]) => (value ?? 0) > 0);
  if (changed.length === 0) {
    return <span>{t('settings.enterprise.orgStatNoChanges')}</span>;
  }
  if (receipt) {
    return (
      <FieldGrid
        columns={1}
        items={changed.map(([key, count, unit]) => ({
          key,
          label: t('settings.enterprise.' + key),
          value: count + ' ' + unit
        }))}
      />
    );
  }
  return (
    <Space size={[8, 8]} wrap>
      {changed.map(([key, value]) => (
        <Tag key={key} bordered={false} color="success">
          {t(`settings.enterprise.${key}`)} +{value}
        </Tag>
      ))}
    </Space>
  );
}

function formatOrgSummary(
  t: (key: string, options?: Record<string, unknown>) => string,
  result: OrgSyncResult
) {
  const summary = result.summary;
  return t('settings.enterprise.orgSyncSummary', {
    departments: (summary.departmentsCreated ?? 0) + (summary.departmentsUpdated ?? 0),
    users: (summary.usersCreated ?? 0) + (summary.usersUpdated ?? 0),
    memberships: summary.membershipsUpserted,
    roles: summary.rolesUpserted,
    assignments: summary.assignmentsUpserted
  });
}
