import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { themeForeground } from '@keeco/shared/theme';
import { Divider, Select, Tag, Typography } from 'antd';
import { Button } from './Controls';
import {
  BadgeCheck,
  Bot,
  Brain,
  Braces,
  CircleHelp,
  Code,
  Files,
  Flame,
  FlaskConical,
  Image,
  LayoutDashboard,
  ListFilter,
  Lock,
  MessagesSquare,
  PanelTop,
  PlugZap,
  Radio,
  ScanSearch,
  ServerCog,
  ShieldCheck,
  Sparkles,
  Type,
  Unlock,
  Wand,
  Workflow,
  Wrench,
  type LucideIcon
} from 'lucide-react';
import type { CSSProperties, MouseEvent } from 'react';
import { useMemo, useState } from 'react';
import type { GlobalTagType, GlobalTagView } from '../../shared/api';
import { useCreateGlobalTag, useGlobalTags } from '../../shared/hooks';
import './GlobalTags.css';

const { Text } = Typography;

const tagIconMap: Record<string, LucideIcon> = {
  'shield-check': ShieldCheck,
  flame: Flame,
  sparkles: Sparkles,
  flask: FlaskConical,
  image: Image,
  bot: Bot,
  badge: BadgeCheck,
  brain: Brain,
  wrench: Wrench,
  braces: Braces,
  radio: Radio,
  type: Type,
  'scan-search': ScanSearch,
  'list-filter': ListFilter,
  code: Code,
  unlock: Unlock,
  lock: Lock,
  'circle-help': CircleHelp,
  'layout-dashboard': LayoutDashboard,
  workflow: Workflow,
  files: Files,
  'server-cog': ServerCog,
  wand: Wand,
  'messages-square': MessagesSquare,
  'plug-zap': PlugZap,
  'panel-top': PanelTop
};

const systemTagColor = 'var(--keeco-color-tag)';

const tagTypeLabels: Record<string, string> = {
  general: '通用',
  official: '官方',
  hot: '热门',
  feature: '模型特性',
  model: '模型',
  agent: '智能体',
  context: '上下文',
  billing: '计费',
  source: '来源',
  custom: '自定义'
};

const tagTypeLabel = (value: string) =>
  interfaceCopy(Object.hasOwn(tagTypeLabels, value) ? tagTypeLabels[value]! : '其他类型');

const tagThemeColor: Record<string, string> = {
  system: systemTagColor,
  primary: systemTagColor,
  blue: '#7c3aed',
  red: '#f5222d',
  orange: '#fa8c16',
  green: '#22c55e',
  cyan: '#13c2c2',
  purple: '#722ed1',
  geekblue: '#2f54eb',
  gray: '#8c8c8c'
};

const swatches = [
  '#ff6b6b',
  '#fa8c16',
  '#fadb14',
  '#8bbb11',
  '#22c55e',
  '#13c2c2',
  '#7c3aed',
  '#2f54eb',
  '#eb2f96',
  '#722ed1',
  '#8c8c8c'
];

export type TagLike = GlobalTagView | string;

interface GlobalTagProps {
  tag: TagLike;
  size?: 'small' | 'default';
  muted?: boolean;
  showFallbackMark?: boolean;
}

interface GlobalTagListProps {
  tags?: TagLike[];
  labels?: string[];
  max?: number;
  size?: 'small' | 'default';
  empty?: string;
}

interface GlobalTagSelectProps {
  value?: string[];
  onChange?: (value: string[]) => void;
  type?: GlobalTagType;
  placeholder?: string;
  disabled?: boolean;
  allowCreate?: boolean;
}

interface SelectedTagProps {
  value: string | number;
  closable: boolean;
  onClose: (event?: MouseEvent<HTMLElement>) => void;
}

export function GlobalTag({ tag, size = 'default', muted, showFallbackMark }: GlobalTagProps) {
  useInterfaceLanguage();
  const resolved = resolveTag(tag);
  const Icon = resolved.iconKey ? tagIconMap[resolved.iconKey] : undefined;
  const accent = tagAccent(resolved);
  const colorStyle = {
    '--global-tag-accent': accent,
    '--global-tag-on-solid': accent === systemTagColor ? undefined : themeForeground(accent)
  } as CSSProperties;
  const classes = [
    'global-tag',
    size === 'small' ? 'global-tag-small' : '',
    muted ? 'global-tag-muted' : ''
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} style={muted ? undefined : colorStyle}>
      {resolved.avatarUrl ? (
        <img className="global-tag-avatar" src={resolved.avatarUrl} alt="" />
      ) : Icon ? (
        <Icon className="global-tag-icon" size={13} />
      ) : showFallbackMark ? (
        <span className="global-tag-fallback-mark">{resolved.label.slice(0, 1).toUpperCase()}</span>
      ) : null}
      <span className="global-tag-label">{resolved.label}</span>
      {resolved.badge ? <span className="global-tag-badge">{resolved.badge}</span> : null}
    </span>
  );
}

export function GlobalTagList({
  tags,
  labels,
  max,
  size,
  empty = interfaceCopy('暂无标签')
}: GlobalTagListProps) {
  useInterfaceLanguage();
  const items = tags ?? labels ?? [];
  if (items.length === 0) {
    return <Text type="secondary">{empty}</Text>;
  }
  const visible = typeof max === 'number' ? items.slice(0, max) : items;
  const overflow = typeof max === 'number' ? items.length - visible.length : 0;
  return (
    <span className="global-tag-list">
      {visible.map((tag, index) => (
        <GlobalTag key={`${resolveTag(tag).label}-${index}`} tag={tag} size={size} />
      ))}
      {overflow > 0 ? <GlobalTag tag={`+${overflow}`} size={size} muted /> : null}
    </span>
  );
}

export function OverflowTagButton({ count, label }: { count: number; label: string }) {
  useInterfaceLanguage();
  return (
    <Button type="text" className="keeco-tag-overflow" aria-label={label} htmlType="button">
      +{count}
    </Button>
  );
}

export function GlobalTagSelect({
  value = [],
  onChange,
  type,
  placeholder = interfaceCopy('搜索或新增标签'),
  disabled,
  allowCreate = true
}: GlobalTagSelectProps) {
  useInterfaceLanguage();
  const [search, setSearch] = useState('');
  const [color, setColor] = useState('');
  const tagsQuery = useGlobalTags({
    search: search.trim() || undefined,
    status: 'active',
    type,
    page: 1,
    pageSize: 100,
    sort: 'sortOrder',
    order: 'asc'
  });
  const createTag = useCreateGlobalTag();
  const tags = tagsQuery.data ?? [];
  const byLabel = useMemo(() => {
    const map = new Map<string, GlobalTagView>();
    tags.forEach((tag) => map.set(tag.label.toLowerCase(), tag));
    return map;
  }, [tags]);
  const exact = byLabel.has(search.trim().toLowerCase());

  const options = tags.map((tag) => ({
    value: tag.id,
    label: (
      <span className="global-tag-select-option">
        <GlobalTag tag={tag} />
        <small>{tagTypeLabel(tag.type)}</small>
      </span>
    ),
    searchText: [tag.label, tag.type, tag.badge, tag.description].join(' ')
  }));

  async function addSearchTag() {
    const label = search.trim();
    if (!label) return;
    const created = await createTag.mutateAsync({
      label,
      type: type ?? 'custom',
      colorTheme: color ? 'custom' : 'system',
      colorHex: color
    });
    onChange?.([...new Set([...value, created.id])]);
    setSearch('');
  }

  return (
    <Select
      mode="multiple"
      allowClear
      showSearch={{ optionFilterProp: 'searchText', onSearch: setSearch }}
      disabled={disabled}
      value={value}
      loading={tagsQuery.isFetching || createTag.isPending}
      placeholder={placeholder}
      options={options}
      tokenSeparators={[',', '，']}
      onChange={(next) => onChange?.(next)}
      tagRender={(props) => (
        <SelectedTag props={props} tag={tags.find((tag) => tag.id === String(props.value))} />
      )}
      popupRender={(menu) => (
        <>
          {menu}
          {allowCreate && search.trim() && !exact ? (
            <>
              <Divider style={{ margin: '8px 0' }} />
              <div className="global-tag-create-panel">
                <div className="global-tag-create-panel-head">
                  <span>
                    {interfaceCopy('新增「')}
                    {search.trim()}」
                  </span>
                  <Button
                    size="small"
                    color="primary"
                    loading={createTag.isPending}
                    onClick={addSearchTag}
                  >
                    {interfaceCopy('添加')}
                  </Button>
                </div>
                <div className="global-tag-color-grid">
                  <button
                    type="button"
                    title={interfaceCopy('系统主色 Primary')}
                    className={[
                      'global-tag-color-swatch',
                      'global-tag-color-swatch-system',
                      color === '' ? 'global-tag-color-swatch-active' : ''
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ '--global-tag-swatch': systemTagColor } as CSSProperties}
                    onClick={() => setColor('')}
                  />
                  {swatches.map((item) => (
                    <button
                      key={item}
                      type="button"
                      title={item}
                      className={[
                        'global-tag-color-swatch',
                        item === color ? 'global-tag-color-swatch-active' : ''
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      style={{ '--global-tag-swatch': item } as CSSProperties}
                      onClick={() => setColor(item)}
                    />
                  ))}
                </div>
              </div>
            </>
          ) : null}
        </>
      )}
    />
  );
}

function SelectedTag({ props, tag }: { props: SelectedTagProps; tag?: GlobalTagView }) {
  useInterfaceLanguage();
  const { value, closable, onClose } = props;
  const resolved = resolveTag(tag ?? String(value));
  return (
    <Tag
      className="global-tag-select-token"
      closable={closable}
      style={{ '--global-tag-accent': tagAccent(resolved) } as CSSProperties}
      onClose={onClose}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <GlobalTag tag={resolved} size="small" />
    </Tag>
  );
}

export function tagAccent(tag: Pick<GlobalTagView, 'colorHex' | 'colorTheme'>) {
  return tag.colorHex || tagThemeColor[tag.colorTheme || 'system'] || systemTagColor;
}

function resolveTag(tag: TagLike): GlobalTagView {
  if (typeof tag !== 'string') return tag;
  return {
    id: tag,
    label: tag,
    iconKey: '',
    avatarUrl: '',
    badge: '',
    colorTheme: 'system',
    colorHex: '',
    type: 'general',
    description: '',
    status: 'active',
    sortOrder: 100,
    usageCount: 0
  };
}
