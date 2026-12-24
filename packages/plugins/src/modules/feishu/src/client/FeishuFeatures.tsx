import { useState } from 'react';
import { ChevronRight, Link2, Search, Send, ShieldCheck } from 'lucide-react';
import { Button, ListItemButton, Modal } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { CatalogDetailContext } from '@keeco/shared/pluginUI/catalogDetail';
import { isMcpModule } from './account-permissions';

const features = [
  {
    title: '文档协作',
    summary: '阅读云文档，按段落追加或替换内容。',
    groups: ['documents', 'document-writing'],
    Icon: Search
  },
  {
    title: '查找资料',
    summary: '浏览知识库与云盘，查询表格、任务、妙记和画板。',
    groups: ['wiki', 'drive', 'sheets', 'base', 'tasks', 'minutes', 'whiteboard'],
    Icon: Link2
  },
  {
    title: '管理日程',
    summary: '查看日历，按授权修改或删除日程。',
    groups: ['calendar'],
    Icon: Send
  }
];

export function FeishuFeatures({
  pkg,
  toolsOnly = false,
  renderCapabilities,
  catalogLabel,
  onManageMcp
}: Pick<CatalogDetailContext, 'pkg' | 'renderCapabilities'> & {
  toolsOnly?: boolean;
  catalogLabel?: string | undefined;
  onManageMcp?: (() => void) | undefined;
}) {
  const [selected, setSelected] = useState<string>();
  const visible = [
    ...features,
    {
      title: '飞书 MCP',
      summary: '查找同事和消息，阅读邮件，处理文档、日程和任务。',
      groups: (pkg.capabilityGroups ?? []).map((group) => group.id).filter(isMcpModule),
      Icon: ShieldCheck
    }
  ].filter(({ groups }) => pkg.capabilityGroups?.some((group) => groups.includes(group.id)));
  const tools = visible.find((feature) => feature.groups.some(isMcpModule));
  const category = selected === 'all' ? 'all' : visible.find((item) => item.title === selected);
  const mcp = category && category !== 'all' && category.groups.some(isMcpModule);
  if (!renderCapabilities || !pkg.publicActions?.length || !visible.length) return null;
  const modal = (
    <Modal
      open={!!category}
      overlaySize="standard"
      footer={
        mcp && onManageMcp && !toolsOnly ? (
          <Button
            type="primary"
            onClick={() => {
              setSelected(undefined);
              onManageMcp();
            }}
          >
            {copy('管理 MCP 权限')}
          </Button>
        ) : null
      }
      title={category === 'all' ? copy('全部功能') : category && copy(category.title)}
      destroyOnHidden
      onCancel={() => setSelected(undefined)}
    >
      {mcp && (
        <p>
          {copy(
            toolsOnly
              ? '在「工具权限」中搜索操作、核对授权范围和补充授权。'
              : '下方列出常用工具。连接个人飞书账号后，可在「管理 MCP 权限」中搜索更多工具、查看可用范围和补充授权。使用前会核对账号授权和可用工具。'
          )}
        </p>
      )}
      {category && renderCapabilities(category === 'all' ? undefined : category.groups)}
    </Modal>
  );
  if (toolsOnly)
    return tools ? (
      <>
        <Button type="link" inline aria-haspopup="dialog" onClick={() => setSelected(tools.title)}>
          {copy('常用工具说明')}
        </Button>
        {modal}
      </>
    ) : null;
  return (
    <section className="feishu-features" aria-label={copy('功能')}>
      <header>
        <h2>{copy('功能')}</h2>
        <span>{copy('{{count}} 项常用操作', { count: pkg.publicActions.length })}</span>
        <Button
          type="link"
          icon={<ChevronRight size={15} />}
          iconPlacement="end"
          onClick={() => setSelected('all')}
        >
          {copy('全部功能')}
        </Button>
      </header>
      <div className="feishu-feature-list">
        {visible
          .filter((feature) => feature !== tools)
          .map((feature) => (
            <ListItemButton
              variant="row"
              key={feature.title}
              aria-haspopup="dialog"
              onClick={() => setSelected(feature.title)}
            >
              <span className="feishu-feature-card">
                <strong>
                  <span>
                    <feature.Icon size={19} aria-hidden />
                  </span>
                  {copy(feature.title)}
                  <ChevronRight size={15} aria-hidden />
                </strong>
                {copy(feature.summary)}
              </span>
            </ListItemButton>
          ))}
      </div>
      {tools && (
        <div className="feishu-feature-mcp">
          <ListItemButton
            variant="row"
            className="feishu-feature-mcp-action"
            aria-haspopup="dialog"
            onClick={() => setSelected(tools.title)}
          >
            <span className="feishu-feature-mcp-content">
              <span className="feishu-mcp-shield">
                <tools.Icon size={22} aria-hidden />
              </span>
              <span>
                <strong>{copy(tools.title)}</strong>
                <small>{catalogLabel || copy(tools.summary)}</small>
              </span>
              <span>
                {copy('查看工具')} <ChevronRight size={15} aria-hidden />
              </span>
            </span>
          </ListItemButton>
          {onManageMcp && (
            <Button type="primary" onClick={onManageMcp}>
              {copy('管理 MCP 权限')}
            </Button>
          )}
        </div>
      )}
      {modal}
    </section>
  );
}
