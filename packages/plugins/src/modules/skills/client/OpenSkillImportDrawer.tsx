import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { UnifiedSearchInput } from '@keeco/components/basic/UnifiedSearchInput';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import {
  Alert,
  App,
  Button,
  Drawer,
  FieldActions,
  Input,
  List,
  Radio,
  Select,
  Space,
  Tag,
  Typography
} from '@keeco/components/basic';
import { Download } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  OpenSkillMarket,
  OpenSkillMarketView,
  SkillImportListingView,
  SkillImportRequest,
  SkillImportPreviewView
} from '@keeco/shared/api';
import { ApiError, useActiveTenantScope } from '@keeco/shared/api';
import {
  useImportOpenSkill,
  useOpenSkillMarkets,
  usePreviewSkillImport,
  useSearchSkillImports
} from '@keeco/plugins/skills/client/hooks/skills';

const { Paragraph, Text } = Typography;

const IMPORT_PROJECT_ACTION_LABELS: Record<SkillImportPreviewView['projectAction'], string> = {
  create: '将新建技能',
  reuse: '复用已有技能',
  update: '更新已有技能'
};

function importProjectActionLabel(action: SkillImportPreviewView['projectAction']) {
  return IMPORT_PROJECT_ACTION_LABELS[action] ?? action;
}

const IMPORT_FINDING_SEVERITY_LABELS: Record<string, string> = {
  block: '无法安装',
  blocking: '无法安装',
  error: '无法安装',
  warn: '注意',
  warning: '注意',
  info: '提示'
};

const IMPORT_FINDING_MESSAGE_LABELS: Record<string, string> = {
  instruction_only: '仅导入 SKILL.md，不执行也不导入脚本和其他仓库文件。'
};

function importFindingSeverityLabel(severity: string) {
  return interfaceCopy(IMPORT_FINDING_SEVERITY_LABELS[severity] ?? '提示');
}

function importFindingMessage(
  finding: SkillImportPreviewView['draft']['review']['findings'][number]
) {
  return interfaceCopy(IMPORT_FINDING_MESSAGE_LABELS[finding.code] ?? finding.message);
}

export function OpenSkillImportDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const tenantId = useActiveTenantScope();
  return open ? <ImportForm key={tenantId} onClose={onClose} /> : null;
}

function ImportForm({ onClose }: { onClose: () => void }) {
  const compact = useMobileForm();
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const { message } = App.useApp();
  const requestGeneration = useRef(0);

  const [market, setMarket] = useState<OpenSkillMarket>('skillhub');
  const [query, setQuery] = useState('');
  const [refInput, setRefInput] = useState('');
  const [listings, setListings] = useState<SkillImportListingView[]>([]);
  const [review, setReview] = useState<{
    preview: SkillImportPreviewView;
    source: SkillImportRequest;
  } | null>(null);
  const preview = review?.preview;
  function invalidatePreview() {
    requestGeneration.current += 1;
    setReview(null);
    return requestGeneration.current;
  }

  const marketsQuery = useOpenSkillMarkets();
  const searchMutation = useSearchSkillImports();
  const previewMutation = usePreviewSkillImport();
  const importMutation = useImportOpenSkill();

  const markets = useMemo<OpenSkillMarketView[]>(
    () => marketsQuery.data ?? [],
    [marketsQuery.data]
  );
  const selectedMarket = markets.find((item) => item.id === market) ?? markets[0];
  const supportsSearch = selectedMarket?.supportsSearch ?? market !== 'url';

  useEffect(
    () => () => {
      requestGeneration.current += 1;
    },
    []
  );
  useEffect(() => {
    if (markets.length && !markets.some((item) => item.id === market)) {
      invalidatePreview();
      setMarket(markets[0].id);
    }
  }, [markets, market]);

  async function runSearch() {
    if (!supportsSearch) {
      void message.info('当前市场不支持搜索，请粘贴技能 URL 后预览');
      return;
    }
    const q = query.trim();
    if (q.length < 1) {
      void message.warning('请输入搜索关键词');
      return;
    }
    const generation = invalidatePreview();
    try {
      const data = await searchMutation.mutateAsync({ market, query: q, limit: 10 });
      if (generation !== requestGeneration.current) return;
      setListings(data);
      if (data.length === 0) {
        void message.info('没有找到匹配的开源技能');
      }
    } catch (error) {
      if (generation === requestGeneration.current)
        void message.error(error instanceof Error ? error.message : '搜索失败');
    }
  }

  async function runPreview(body: {
    market: OpenSkillMarket;
    owner?: string;
    slug?: string;
    ref?: string;
  }) {
    const generation = invalidatePreview();
    setRefInput(body.ref ?? `${body.owner}/${body.slug}`);
    try {
      const result = await previewMutation.mutateAsync(body);
      if (generation === requestGeneration.current) setReview({ preview: result, source: body });
    } catch (error) {
      if (generation === requestGeneration.current)
        void message.error(error instanceof Error ? error.message : '预览失败');
    }
  }

  async function runImport() {
    if (
      !review ||
      !preview?.draft.review.allowed ||
      preview.revisionAction === 'blocked' ||
      importMutation.isPending
    )
      return;
    const generation = requestGeneration.current;
    try {
      const result = await importMutation.mutateAsync({
        ...review.source,
        expectedSourceDigest: preview.draft.sourceDigest
      });
      if (generation !== requestGeneration.current) return;
      void message.success(
        result.revisionAction === 'skip'
          ? `相同版本已存在，未重复创建：${result.key}`
          : `技能已导入：${result.key}`
      );
      onClose();
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      if (error instanceof ApiError && error.status === 409) invalidatePreview();
      void message.error(error instanceof Error ? error.message : '导入失败');
    }
  }

  const marketOptions =
    markets.length > 0
      ? markets.map((item) => ({ label: item.displayName, value: item.id }))
      : [
          { label: 'SkillHub', value: 'skillhub' },
          { label: 'ClawHub', value: 'clawhub' },
          { label: 'Skills.sh', value: 'skillssh' },
          { label: 'SkillsMP', value: 'skillsmp' },
          { label: 'URL / SKILL.md', value: 'url' }
        ];
  function changeMarket(next: OpenSkillMarket) {
    setMarket(next);
    setListings([]);
    invalidatePreview();
  }

  return (
    <Drawer
      title={interfaceCopy('导入开源技能')}
      open
      onClose={() => {
        if (!importMutation.isPending) onClose();
      }}
      overlaySize="standard"
      destroyOnHidden
      extra={
        <Button
          type="primary"
          icon={<Download size={14} />}
          disabled={!preview?.draft.review.allowed || preview.revisionAction === 'blocked'}
          loading={importMutation.isPending}
          onClick={() => void runImport()}
        >
          {interfaceCopy('确认导入')}
        </Button>
      }
    >
      <Space orientation="vertical" size={16} style={{ width: '100%' }}>
        <div>
          <Text type="secondary">{interfaceCopy('市场')}</Text>
          <div style={{ marginTop: 8 }}>
            {compact ? (
              <Select
                style={{ width: '100%' }}
                aria-label={interfaceCopy('技能来源市场')}
                disabled={importMutation.isPending}
                value={market}
                onChange={changeMarket}
                options={marketOptions}
              />
            ) : (
              <Radio.Group
                aria-label={interfaceCopy('技能来源市场')}
                disabled={importMutation.isPending}
                value={market}
                onChange={(event) => changeMarket(event.target.value)}
                optionType="button"
                options={marketOptions}
              />
            )}
          </div>
        </div>

        {supportsSearch ? (
          <FieldActions
            field={
              <UnifiedSearchInput
                allowClear

                placeholder={interfaceCopy('搜索公开技能')}
                value={query}
                disabled={importMutation.isPending}
                onChange={(value) => {
                  invalidatePreview();
                  setListings([]);
                  setQuery(value);
                }}
                onPressEnter={() => void runSearch()}
              />
            }
            actions={
              <Button
                disabled={importMutation.isPending}
                loading={searchMutation.isPending}
                onClick={() => void runSearch()}
              >
                {interfaceCopy('搜索')}
              </Button>
            }
          />
        ) : (
          <Alert
            type="info"
            showIcon
            title="该来源不提供目录搜索"
            description={interfaceCopy(
              '请粘贴 GitHub blob/raw 或 allowlisted 的 SKILL.md HTTPS 链接后预览导入。来源提供技能库搜索时，可切换来源后检索。'
            )}
          />
        )}

        <FieldActions
          field={
            <Input
              aria-label={interfaceCopy('技能来源链接或标识')}
              allowClear
              placeholder={
                supportsSearch
                  ? interfaceCopy('或粘贴 owner/slug 或技能 URL')
                  : interfaceCopy('粘贴 SKILL.md / GitHub blob 或 raw URL')
              }
              value={refInput}
              disabled={importMutation.isPending}
              onChange={(event) => {
                invalidatePreview();
                setRefInput(event.target.value);
              }}
              onPressEnter={() => void runPreview({ market, ref: refInput.trim() })}
            />
          }
          actions={
            <Button
              disabled={importMutation.isPending}
              loading={previewMutation.isPending}
              onClick={() => void runPreview({ market, ref: refInput.trim() })}
            >
              {interfaceCopy('预览')}
            </Button>
          }
        />

        {listings.length > 0 ? (
          <List
            size="small"
            header="搜索结果"
            dataSource={listings}
            renderItem={(item) => (
              <List.Item
                actions={[
                  <Button
                    disabled={importMutation.isPending}
                    key="preview"
                    type="link"
                    onClick={() =>
                      void runPreview({
                        market: item.market,
                        owner: item.owner,
                        slug: item.slug,
                        ...(item.sourceUrl ? { ref: item.sourceUrl } : {})
                      })
                    }
                  >
                    {interfaceCopy('预览')}
                  </Button>
                ]}
              >
                <List.Item.Meta
                  title={
                    <Space wrap>
                      <Text strong>{item.name}</Text>
                      {item.owner ? (
                        <Tag>
                          {item.owner}/{item.slug}
                        </Tag>
                      ) : (
                        <Tag>{item.slug}</Tag>
                      )}
                    </Space>
                  }
                  description={item.description || '暂无描述'}
                />
              </List.Item>
            )}
          />
        ) : null}

        {preview ? (
          <Space orientation="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={preview.draft.review.allowed ? 'success' : 'error'}
              showIcon
              title={
                preview.draft.review.allowed
                  ? `可导入 · ${importProjectActionLabel(preview.projectAction)}${
                      preview.revisionAction === 'skip' ? ' · 相同版本已存在' : ''
                    }`
                  : '安全审查未通过，不能导入'
              }
              description={
                [
                  preview.revisionAction === 'blocked'
                    ? '当前状态不允许创建新内容版本。'
                    : preview.revisionAction === 'skip'
                      ? '来源内容与现有版本一致，导入时不会重复创建。'
                      : null,
                  ...preview.draft.review.findings.map(
                    (finding) =>
                      `[${importFindingSeverityLabel(finding.severity)}] ${importFindingMessage(finding)}`
                  )
                ]
                  .filter(Boolean)
                  .join('\n') || undefined
              }
            />
            <div>
              <Text strong>{preview.draft.name}</Text>
              <div>
                <Text type="secondary">
                  {[
                    preview.draft.owner ? `${preview.draft.owner}/${preview.draft.slug}` : null,
                    preview.draft.key
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </div>
              {preview.draft.sourceUrl ? (
                <Paragraph type="secondary" style={{ marginBottom: 0 }}>
                  <a href={preview.draft.sourceUrl} target="_blank" rel="noreferrer">
                    {interfaceCopy('查看来源')}
                  </a>
                </Paragraph>
              ) : null}
            </div>
            <div>
              <Text type="secondary">{interfaceCopy('适配后的 SKILL.md')}</Text>
              <Input.TextArea
                aria-label={interfaceCopy('适配后的 SKILL.md')}
                value={preview.draft.instruction}
                readOnly
                autoSize={{ minRows: 10, maxRows: 24 }}
                style={{
                  marginTop: 8
                }}
              />
            </div>
          </Space>
        ) : null}
      </Space>
    </Drawer>
  );
}
