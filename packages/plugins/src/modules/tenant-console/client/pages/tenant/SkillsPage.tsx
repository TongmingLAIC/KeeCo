import { skillEditors } from '@keeco/shared/pluginUI/skillEditors';
import { skillInventory } from '@keeco/shared/pluginUI/skillInventory';
import { UnavailableSurface } from '@keeco/shared/pluginUI/optionalSurface';
import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';
import { localizedAsset, assetLocalization, type AssetLocalization } from '@keeco/contracts';
import {
  App,
  Button,
  ContentState,
  Form,
  Input,
  Modal,
  QueryState,
  Select,
  Tag
} from '@keeco/components/basic';

import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Sparkles, Zap } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';
import { TenantCatalogRefresh, TenantCatalogRows, TenantListToolbar } from './TenantListToolbar';
import { formatActivityDateTime, formatFullDateTime } from '@keeco/shared/format';

import { ProPageContainer } from '@keeco/components/advanced';
import SkillDetail from './SkillDrawer';
import {
  skillOrigins,
  skillStates,
  skillStatusColor,
  skillCatalogStatus,
  skillSourceOwner
} from './skillCatalog';
import './PluginGovernance.css';
import './SkillsPage.css';

interface CreateSkillForm extends Omit<AssetLocalization, 'name' | 'description'> {
  instruction: string;
  name: import('@keeco/contracts').AssetText;
  description?: import('@keeco/contracts').AssetText;
}

export default function SkillsPage() {
  if (!skillInventory || !skillEditors) return <UnavailableSurface />;
  const { useTenantSkills } = skillInventory;
  const { useCreateTenantSkill, SKILL_INSTRUCTION_LIMIT_BYTES, byteSize, OpenSkillImportDrawer } =
    skillEditors;

  const { tid: tenantId } = useAdminRouteQuery();
  const { message } = App.useApp();
  const compact = useMobileForm();
  const [createForm] = Form.useForm<CreateSkillForm>();
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const importAction = (
    <Button
      color="primary"
      variant="filled"
      className="governance-import"
      onClick={() => setImportOpen(true)}
    >
      导入技能
    </Button>
  );
  const navigate = useNavigate();
  const location = useLocation();
  const skillId = params.get('skill');
  const openedSkill = useRef<string | null>(null);
  const listReturn = useRef<{ id: string; scroll: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const skillsQuery = useTenantSkills({ enabled: !skillId });
  const createSkill = useCreateTenantSkill();
  const skills = skillsQuery.data ?? [];
  const query = params.get('q') ?? '';
  const origin = filterValue(skillOrigins, params.get('origin'));
  const status = filterValue(skillStates, params.get('status'));
  const filtered = Boolean(query.trim() || origin || status);
  const origins = options(
    {
      authored: skillOrigins.authored,
      imported: skillOrigins.imported,
      builtin: skillOrigins.builtin
    },
    '全部来源'
  );
  if (
    origin === 'unrecorded' ||
    skills.some((skill) => !skill.origin || skill.origin === 'unrecorded')
  ) {
    origins.push({ value: 'unrecorded', label: skillOrigins.unrecorded });
  }

  useLayoutEffect(() => {
    const main = root.current?.closest('main');
    if (skillId) {
      if (openedSkill.current !== skillId) {
        openedSkill.current = skillId;
        listReturn.current = location.state?.skillListReturn ?? null;
        if (main) main.scrollTop = 0;
      }
      return;
    }
    openedSkill.current = null;
    if (skillsQuery.data && listReturn.current) {
      const { id, scroll } = listReturn.current;
      root.current
        ?.querySelector<HTMLAnchorElement>(`a[data-skill-id="${CSS.escape(id)}"]`)
        ?.focus({ preventScroll: true });
      if (main) main.scrollTop = scroll;
      listReturn.current = null;
    }
  }, [skillId, location.state, skillsQuery.data]);

  function detailSearch(id: string) {
    const next = new URLSearchParams(params);
    next.set('skill', id);
    return '?' + next.toString();
  }
  function openSkill(id: string) {
    navigate(
      { search: detailSearch(id) },
      {
        state: {
          skillListReturn: {
            id,
            scroll: root.current?.closest('main')?.scrollTop ?? 0
          }
        }
      }
    );
  }
  function returnToList() {
    if (location.state?.skillListReturn) {
      navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    for (const key of ['skill', 'revision', 'file', 'edit']) next.delete(key);
    setParams(next, { replace: true });
  }
  function applySearch(filters: { query: string; origin: string; status: string }) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries({
      q: filters.query,
      origin: filters.origin,
      status: filters.status
    })) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    setParams(next, { replace: true });
  }
  const clearFilters = () => applySearch({ query: '', origin: '', status: '' });
  const results = skills.filter(
    (skill) =>
      (!origin || (skill.origin ?? 'unrecorded') === origin) &&
      (!status || skillCatalogStatus(skill) === status) &&
      (!query.trim() ||
        [skill.name, skill.description, skill.key].some((value) =>
          value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
        ))
  );

  const pageDraft = useManagementFormDraft(createOpen, createSkill.isPending);
  async function submitCreateSkill() {
    setCreateError('');
    let values: CreateSkillForm;
    try {
      values = await createForm.validateFields();
    } catch {
      return;
    }
    try {
      const skill = await createSkill.mutateAsync({
        instruction: values.instruction,
        ...assetLocalization(values),
        name: assetLocalization(values).name ?? localizedAsset(values, 'zh-CN').name,
        description:
          assetLocalization(values).description ?? localizedAsset(values, 'zh-CN').description
      });
      void message.success(
        skill.latestRevisionNumber
          ? `技能 ${assetDisplayView(skill).name} 已创建，正文已保存为版本 ${skill.latestRevisionNumber}`
          : `技能 ${assetDisplayView(skill).name} 已创建`
      );
      setCreateOpen(false);
      createForm.resetFields();
      pageDraft.saved(() => openSkill(skill.id));
    } catch (error) {
      setCreateError(
        error instanceof Error && error.message ? error.message : '创建失败，请稍后重试'
      );
    }
  }

  return (
    <ProPageContainer surface="admin">
      <div ref={root} className="governance-page keeco-skill-page">
        {skillId ? (
          <SkillDetail key={skillId} skillId={skillId} onBack={returnToList} />
        ) : (
          <>
            <PageHeader
              title="技能管理"
              description="维护企业技能的正文版本，查看来源与可用状态。"
              actions={
                <>
                  <EnterpriseCreatorReviewEntry kind="skill" tenantId={tenantId} />
                  {compact && importAction}
                  <TenantCatalogRefresh
                    fetching={skillsQuery.isFetching}
                    onRefresh={skillsQuery.refetch}
                  />
                </>
              }
              primaryAction={
                <Button type="primary" onClick={() => setCreateOpen(true)}>
                  新建技能
                </Button>
              }
            />
            <PagePanel flush aria-label="技能列表" aria-busy={skillsQuery.isPending}>
              <TenantListToolbar
                label="来源"
                beforeSearch={!compact && importAction}
                moreFilterCount={status ? 1 : 0}
                value={origin}
                options={origins}
                onChange={(value) => applySearch({ query, origin: value, status })}
                search={{
                  'aria-label': '搜索技能名称、简介或标识',
                  placeholder: '搜索技能',
                  value: query,
                  onChange: (q) => applySearch({ query: q, origin, status })
                }}
                onReset={filtered ? clearFilters : undefined}
              >
                <Select
                  aria-label="状态"
                  className="tenant-catalog-status-filter"
                  value={status}
                  options={options(skillStates, '全部状态')}
                  onChange={(value: string) => applySearch({ query, origin, status: value })}
                />
              </TenantListToolbar>
              <TenantCatalogRows columns={['技能', '来源', '最新内容', '更新时间', '状态']}>
                <QueryState
                  loadingLabel="正在读取技能"
                  isLoading={skillsQuery.isPending}
                  error={skillsQuery.error}
                  data={results}
                  isEmpty={(data) => !data.length}
                  onRetry={() => skillsQuery.refetch()}
                  empty={
                    filtered ? (
                      <ContentState
                        title="没有匹配的技能"
                        description="调整搜索词、来源或状态后再试。"
                        actions={<Button onClick={clearFilters}>清除筛选</Button>}
                      />
                    ) : (
                      <ContentState
                        icon={<Sparkles size={32} aria-hidden />}
                        title="还没有技能"
                        description="新建技能或导入开源技能，完善正文后可供智能体选用。"
                        actions={
                          <Button type="primary" onClick={() => setCreateOpen(true)}>
                            新建技能
                          </Button>
                        }
                      />
                    )
                  }
                >
                  {(items) => (
                    <div>
                      {items.map((skill) => {
                        const state = skillCatalogStatus(skill);
                        return (
                          <Link
                            key={skill.id}
                            to={{ search: detailSearch(skill.id) }}
                            data-skill-id={skill.id}
                            onClick={(e) => {
                              if (
                                !e.metaKey &&
                                !e.ctrlKey &&
                                !e.shiftKey &&
                                !e.altKey &&
                                e.button === 0
                              ) {
                                e.preventDefault();
                                openSkill(skill.id);
                              }
                            }}
                            className="tenant-catalog-columns tenant-catalog-record"
                          >
                            <span className="tenant-catalog-title">
                              <Zap size={18} aria-hidden />
                              <span>
                                <strong>{skill.name}</strong>
                                {skill.description && <small>{skill.description}</small>}
                              </span>
                            </span>
                            <span>
                              {skillOrigins[skill.origin ?? 'unrecorded']}
                              {skillSourceOwner(skill) && <small>{skillSourceOwner(skill)}</small>}
                            </span>
                            <span>
                              {skill.latestRevisionNumber
                                ? `第 ${skill.latestRevisionNumber} 版`
                                : '尚无正文'}
                            </span>
                            <time
                              dateTime={skill.updatedAt}
                              title={formatFullDateTime(skill.updatedAt)}
                            >
                              {formatActivityDateTime(skill.updatedAt)}
                            </time>
                            <span>
                              <Tag
                                className="tenant-list-badge"
                                data-tone={skillStatusColor[state]}
                                color={skillStatusColor[state] ?? 'default'}
                                variant="filled"
                              >
                                {skillStates[state]}
                              </Tag>
                              {skill.canManage === false && <small>只读</small>}
                            </span>
                          </Link>
                        );
                      })}
                      <div className="tenant-catalog-count">当前显示 {items.length} 条记录</div>
                    </div>
                  )}
                </QueryState>
              </TenantCatalogRows>
            </PagePanel>
            <Modal
              title={
                <span className="skill-create-title">
                  <span className="enterprise-detail-icon">
                    <Zap aria-hidden size={21} />
                  </span>
                  新建技能
                </span>
              }
              className="skill-create-modal"
              classNames={{
                container: 'skill-create-container',
                footer: 'skill-create-footer',
                close: 'skill-create-close'
              }}
              open={createOpen}
              overlaySize="standard"
              okText="创建技能"
              cancelText="取消"
              confirmLoading={createSkill.isPending}
              onCancel={() => {
                if (!createSkill.isPending) setCreateOpen(false);
              }}
              onOk={() => {
                void submitCreateSkill();
              }}
            >
              <Form
                form={createForm}
                classNames={{ label: 'skill-create-label' }}
                onValuesChange={pageDraft.changed}
                layout={compact ? 'vertical' : 'horizontal'}
                labelAlign="left"
                colon={false}
                labelCol={compact ? undefined : { flex: '31%' }}
                wrapperCol={compact ? undefined : { flex: '1' }}
                disabled={createSkill.isPending}
              >
                <AssetLocalizationFields translationLabel="名称与描述的多语言" />
                <Form.Item
                  name="instruction"
                  label="技能正文"
                  rules={[
                    { required: true, whitespace: true, message: '请填写技能正文' },
                    {
                      type: 'number',
                      max: SKILL_INSTRUCTION_LIMIT_BYTES,
                      transform: (value: string) => byteSize(value ?? ''),
                      message: '正文不能超过 64 KB'
                    }
                  ]}
                >
                  <Input.TextArea
                    rows={compact ? 4 : 3}
                    placeholder="说明什么时候使用、怎样完成，以及需要输出什么。"
                  />
                </Form.Item>
                <StatusNotice as="p" tone="info">
                  正文最多 64 KB。写清使用时机、执行步骤和输出要求。
                </StatusNotice>
                {createError ? (
                  <StatusNotice as="p" tone="error" role="alert">
                    {createError}
                  </StatusNotice>
                ) : null}
              </Form>
            </Modal>

            <OpenSkillImportDrawer open={importOpen} onClose={() => setImportOpen(false)} />
          </>
        )}
      </div>
    </ProPageContainer>
  );
}

function options(labels: Record<string, string>, all: string) {
  return [
    { value: '', label: all },
    ...Object.entries(labels).map(([value, label]) => ({ value, label }))
  ];
}

function filterValue(labels: Record<string, string>, value: string | null) {
  return value && Object.hasOwn(labels, value) ? value : '';
}
