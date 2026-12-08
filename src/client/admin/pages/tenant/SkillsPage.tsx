import { useManagementFormDraft } from '@keeco/shared/auth/managementDrafts';
import { assetDisplayView } from '@keeco/shared/assetLocalization';
import { AssetLocalizationFields } from '@keeco/components/advanced/AssetLocalizationFields';
import { localizedAsset, assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { App, Button, ContentState, Form, Input, Modal, Tag } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { PageActionsSlot, PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { Plus, Sparkles } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useAdminRouteQuery } from '../../routing';
import { EnterpriseCreatorReviewEntry } from './EnterpriseCreatorReviews';
import { formatActivityDateTime, formatFullDateTime } from '@keeco/shared/format';
import { useCreateTenantSkill, useTenantSkills } from '@keeco/plugins/skills/client/hooks/skills';
import { QueryState, Select } from '@keeco/components/basic';
import { OpenSkillImportDrawer } from '@keeco/plugins/skills/client/OpenSkillImportDrawer';
import { ProPageContainer } from '@keeco/components/advanced';
import SkillDetail from './SkillDrawer';
import {
  skillOrigins,
  skillStates,
  skillStatusColor,
  skillCatalogStatus,
  skillSourceOwner
} from './skillCatalog';
import './SkillsPage.css';

interface CreateSkillForm extends Omit<AssetLocalization, 'name' | 'description'> {
  instruction: string;
  name: import('@keeco/contracts').AssetText;
  description?: import('@keeco/contracts').AssetText;
}

export default function SkillsPage() {
  const { tid: tenantId } = useAdminRouteQuery();
  const { message } = App.useApp();
  const [createForm] = Form.useForm<CreateSkillForm>();
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [params, setParams] = useSearchParams();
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
  const origin = params.get('origin') ?? '';
  const status = params.get('status') ?? '';
  const filtered = Boolean(
    query.trim() || labelOf(skillOrigins, origin) || labelOf(skillStates, status)
  );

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
    for (const key of ['skill', 'revision', 'file']) next.delete(key);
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
                  <Button onClick={() => setImportOpen(true)}>导入技能</Button>
                  <Button
                    loading={skillsQuery.isFetching}
                    onClick={() => void skillsQuery.refetch()}
                  >
                    刷新
                  </Button>
                </>
              }
              primaryAction={
                <Button
                  type="primary"
                  icon={<Plus size={16} aria-hidden />}
                  onClick={() => setCreateOpen(true)}
                >
                  新建技能
                </Button>
              }
            />
            <PagePanel flush aria-label="技能列表" aria-busy={skillsQuery.isLoading}>
              <div className="governance-filter-bar">
                <UnifiedSearchInput
                  className="governance-filter-search"
                  aria-label="搜索技能"
                  placeholder="搜索名称、简介或标识"
                  value={query}
                  onChange={(q) => applySearch({ query: q, origin, status })}
                />
                <Select
                  aria-label="来源"
                  className="governance-filter-select"
                  value={labelOf(skillOrigins, origin) ? origin : ''}
                  options={options(skillOrigins, '全部来源')}
                  onChange={(value: string) => applySearch({ query, origin: value, status })}
                />
                <Select
                  aria-label="状态"
                  className="governance-filter-select"
                  value={labelOf(skillStates, status) ? status : ''}
                  options={options(skillStates, '全部状态')}
                  onChange={(value: string) => applySearch({ query, origin, status: value })}
                />
                {filtered && (
                  <Button type="text" onClick={clearFilters}>
                    清除筛选
                  </Button>
                )}
                <PageActionsSlot />
              </div>
              <QueryState
                isLoading={skillsQuery.isLoading}
                error={skillsQuery.error}
                data={results}
                isEmpty={(data) => !data.length}
                onRetry={() => skillsQuery.refetch()}
                empty={
                  skills.length ? (
                    <ContentState
                      title="没有匹配的技能"
                      description="调整搜索词、来源或状态后再试。"
                      actions={<Button onClick={clearFilters}>清除筛选</Button>}
                    />
                  ) : (
                    <ContentState
                      icon={<Sparkles size={32} aria-hidden />}
                      title="还没有技能"
                      description="新建技能或从文件导入后，智能体即可按需选用。"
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
                  <div className="keeco-skill-list">
                    <div className="keeco-skill-columns keeco-skill-labels" aria-hidden="true">
                      {['技能', '最新内容', '状态', '来源', '更新时间'].map((label) => (
                        <span key={label}>{label}</span>
                      ))}
                    </div>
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
                          className="keeco-skill-columns keeco-skill-row"
                        >
                          <span>
                            <strong>{skill.name}</strong>
                            {skill.description && <small>{skill.description}</small>}
                          </span>
                          <span>
                            {skill.latestRevisionNumber
                              ? '版本 ' + skill.latestRevisionNumber
                              : '尚无正文'}
                          </span>
                          <span>
                            <Tag color={skillStatusColor[state] ?? 'default'} bordered={false}>
                              {skillStates[state]}
                            </Tag>
                            {skill.canManage === false && <small>只读</small>}
                          </span>
                          <span>
                            {skillOrigins[skill.origin ?? 'unrecorded']}
                            {skillSourceOwner(skill) && <small>{skillSourceOwner(skill)}</small>}
                          </span>
                          <time
                            dateTime={skill.updatedAt}
                            title={formatFullDateTime(skill.updatedAt)}
                          >
                            {formatActivityDateTime(skill.updatedAt)}
                          </time>
                        </Link>
                      );
                    })}
                  </div>
                )}
              </QueryState>
            </PagePanel>
            <Modal
              title="新建技能"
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
                onValuesChange={pageDraft.changed}
                layout="vertical"
                disabled={createSkill.isPending}
              >
                <AssetLocalizationFields />
                <Form.Item
                  name="instruction"
                  label="技能正文"
                  rules={[
                    { required: true, whitespace: true, message: '请填写技能正文' },
                    { max: 64 * 1024, message: '正文不能超过 64KB' }
                  ]}
                >
                  <Input.TextArea
                    rows={8}
                    placeholder="说明什么时候使用、怎样完成，以及需要输出什么。"
                  />
                </Form.Item>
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

/** Resolve a URL-supplied filter value to its catalog label, ignoring unknown values. */
function labelOf(labels: Record<string, string>, value: string) {
  return Object.hasOwn(labels, value) ? labels[value] : '';
}
