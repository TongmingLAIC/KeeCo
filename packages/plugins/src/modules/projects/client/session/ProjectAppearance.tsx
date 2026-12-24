import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useRef, useState } from 'react';
import {
  defaultProjectAppearance,
  projectColors,
  projectEmojiValues,
  projectIconNames,
  type ProjectAppearance
} from '@keeco/contracts';
import {
  BookOpen,
  Brain,
  Briefcase,
  Camera,
  ChartColumn,
  ChevronDown,
  Code,
  Coffee,
  FlaskConical,
  Folder,
  Gift,
  Globe,
  GraduationCap,
  Heart,
  Leaf,
  Lightbulb,
  Music,
  Palette,
  Pencil,
  Plane,
  Rocket,
  Star,
  Target,
  Terminal,
  Wrench,
  type LucideIcon
} from 'lucide-react';
import {
  Button,
  Checkbox,
  IconButton,
  PickerPopover,
  Tabs,
  UnifiedSearchInput
} from '@keeco/components/basic';
import { PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ProjectIcon, type ProjectIconState } from '@keeco/shared/icons/ProjectIcon';
import './ProjectAppearance.css';

const icons: Record<(typeof projectIconNames)[number], { icon: LucideIcon; label: string }> = {
  folder: { icon: Folder, label: '文件夹' },
  briefcase: { icon: Briefcase, label: '工作' },
  book: { icon: BookOpen, label: '阅读' },
  'graduation-cap': { icon: GraduationCap, label: '学习' },
  code: { icon: Code, label: '代码' },
  terminal: { icon: Terminal, label: '终端' },
  pencil: { icon: Pencil, label: '写作' },
  palette: { icon: Palette, label: '设计' },
  music: { icon: Music, label: '音乐' },
  camera: { icon: Camera, label: '摄影' },
  globe: { icon: Globe, label: '全球' },
  plane: { icon: Plane, label: '旅行' },
  chart: { icon: ChartColumn, label: '数据' },
  flask: { icon: FlaskConical, label: '实验' },
  brain: { icon: Brain, label: '思考' },
  heart: { icon: Heart, label: '心愿' },
  star: { icon: Star, label: '星标' },
  rocket: { icon: Rocket, label: '火箭' },
  coffee: { icon: Coffee, label: '咖啡' },
  leaf: { icon: Leaf, label: '植物' },
  wrench: { icon: Wrench, label: '工具' },
  gift: { icon: Gift, label: '礼物' },
  lightbulb: { icon: Lightbulb, label: '灵感' },
  target: { icon: Target, label: '目标' }
};
const emojiLabels = [
  '文件夹',
  '工作',
  '阅读',
  '学习',
  '代码',
  '设计',
  '音乐',
  '摄影',
  '全球',
  '旅行',
  '数据',
  '实验',
  '思考',
  '心愿',
  '星标',
  '火箭',
  '咖啡',
  '植物',
  '工具',
  '礼物',
  '灵感',
  '目标',
  '家庭',
  '宠物'
];
const colorLabels = {
  default: '默认颜色',
  red: '红色',
  orange: '橙色',
  yellow: '黄色',
  green: '绿色',
  blue: '蓝色',
  purple: '紫色',
  pink: '粉色'
};

/** One persisted project mark across navigation, selectors and project details. */
export function ProjectMark({
  appearance = defaultProjectAppearance,
  size = 16,
  state
}: {
  appearance?: ProjectAppearance;
  size?: number;
  state?: ProjectIconState;
}) {
  const filled = appearance.kind === 'icon' && appearance.filled === true;
  const Icon = appearance.kind === 'icon' ? icons[appearance.value].icon : null;
  return (
    <span
      className="sess-project-mark"
      data-project-color={appearance.color}
      data-project-symbol={appearance.value}
      data-project-fill={filled ? 'filled' : undefined}
      aria-hidden="true"
      style={{ fontSize: size }}
    >
      {Icon === Folder ? (
        <ProjectIcon size={size} state={state} filled={filled} />
      ) : Icon ? (
        <Icon size={size} fill={filled ? 'currentColor' : 'none'} strokeWidth={filled ? 1.5 : 2} />
      ) : (
        appearance.value
      )}
    </span>
  );
}

export function ProjectAppearancePicker({
  value,
  onChange,
  triggerVariant,
  disabled = false
}: {
  value: ProjectAppearance;
  onChange: (value: ProjectAppearance) => void;
  triggerVariant?: 'text' | 'outlined';
  disabled?: boolean;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ProjectAppearance['kind']>('icon');
  const [query, setQuery] = useState('');
  const [filledChoice, setFilledChoice] = useState(false);
  const trigger = useRef<HTMLButtonElement | HTMLAnchorElement>(null);
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  const search = query.trim().toLocaleLowerCase();
  const matches = (label: string, key: string) =>
    `${label} ${interfaceCopy(label)} ${key}`.toLocaleLowerCase().includes(search);
  const options =
    kind === 'icon'
      ? projectIconNames
          .filter((key) => matches(icons[key].label, key))
          .map((key) => ({ kind: 'icon' as const, value: key, label: icons[key].label }))
      : projectEmojiValues.flatMap((emoji, index) =>
          matches(emojiLabels[index]!, emoji)
            ? [{ kind: 'emoji' as const, value: emoji, label: emojiLabels[index]! }]
            : []
        );
  const colorChoices = (
    <div className="sess-project-color-options" role="group" aria-label={interfaceCopy('图标颜色')}>
      {projectColors.map((color) => (
        <Button
          key={color}
          type="text"
          inline
          aria-label={interfaceCopy(colorLabels[color])}
          title={interfaceCopy(colorLabels[color])}
          aria-pressed={value.color === color}
          disabled={disabled}
          className="sess-project-color-option"
          data-project-color={color}
          onClick={() => onChange({ ...value, color })}
        >
          <span className="sess-project-color-swatch" aria-hidden="true" />
        </Button>
      ))}
    </div>
  );
  return (
    <PickerPopover
      overlaySize="compact"
      open={open && !disabled}
      trigger="click"
      placement="bottomLeft"
      align={{ overflow: { shiftY: true } }}
      destroyOnHidden
      onOpenChange={(visible) => {
        setOpen(visible);
        if (visible) {
          setKind(value.kind);
          setQuery('');
          setFilledChoice(value.kind === 'icon' && value.filled === true);
        }
      }}
      content={
        <PickerPopoverDialog
          className="sess-project-appearance-picker"
          aria-label={interfaceCopy('选择项目图标和颜色')}
          onDismiss={close}
        >
          <Tabs
            className="sess-project-appearance-tabs"
            activeKey={kind}
            onChange={(key) => {
              setKind(key as ProjectAppearance['kind']);
              setQuery('');
            }}
            tabBarExtraContent={
              kind === 'icon' ? (
                <Checkbox
                  className="sess-project-fill-option"
                  checked={filledChoice}
                  disabled={disabled}
                  onChange={(event) => {
                    const next = event.target.checked;
                    setFilledChoice(next);
                    if (value.kind !== 'icon') return;
                    onChange(
                      next
                        ? { ...value, filled: true }
                        : { kind: 'icon', value: value.value, color: value.color }
                    );
                  }}
                >
                  {interfaceCopy('填充')}
                </Checkbox>
              ) : null
            }
            items={[
              { key: 'icon', label: interfaceCopy('图标') },
              { key: 'emoji', label: interfaceCopy('表情符号') }
            ]}
          />
          <UnifiedSearchInput
            autoFocus
            presentation="picker"
            variant="filled"
            value={query}
            onChange={setQuery}
            aria-label={interfaceCopy('搜索图标或表情')}
            placeholder={interfaceCopy('搜索图标或表情')}
          />
          {kind === 'icon' ? colorChoices : null}
          <div
            className="sess-project-symbol-options"
            role="group"
            aria-label={interfaceCopy(kind === 'icon' ? '图标' : '表情符号')}
          >
            {options.map((option) => {
              const selected = value.kind === option.kind && value.value === option.value;
              const appearance: ProjectAppearance =
                option.kind === 'icon'
                  ? {
                      kind: 'icon',
                      value: option.value,
                      color: value.color,
                      ...(filledChoice ? { filled: true as const } : {})
                    }
                  : { kind: 'emoji', value: option.value, color: value.color };
              return (
                <IconButton
                  key={option.value}
                  label={interfaceCopy(option.label)}
                  icon={<ProjectMark appearance={appearance} size={23} />}
                  color={selected ? 'primary' : 'default'}
                  variant={selected ? 'filled' : 'text'}
                  disabled={disabled}
                  aria-pressed={selected}
                  className="sess-project-symbol-option"
                  onClick={() => {
                    onChange(appearance);
                    close();
                  }}
                />
              );
            })}
          </div>
          {!options.length ? (
            <StatusNotice as="p" tone="info" role="status">
              {interfaceCopy('没有匹配的图标或表情')}
            </StatusNotice>
          ) : null}
          <Button
            type="text"
            color="primary"
            disabled={disabled}
            onClick={() => {
              setFilledChoice(false);
              onChange(defaultProjectAppearance);
              close();
            }}
          >
            {interfaceCopy('恢复默认图标')}
          </Button>
        </PickerPopoverDialog>
      }
    >
      <Button
        ref={trigger}
        htmlType="button"
        variant={triggerVariant}
        inline={triggerVariant === 'text'}
        hoverStyle={triggerVariant === 'text' ? 'outlined' : undefined}
        color={open && !disabled ? 'primary' : 'default'}
        className="sess-project-appearance-trigger"
        disabled={disabled}
        aria-label={interfaceCopy('选择项目图标和颜色')}
        title={interfaceCopy('选择项目图标和颜色')}
        aria-haspopup="dialog"
        aria-expanded={open && !disabled}
      >
        <ProjectMark appearance={value} size={triggerVariant === 'text' ? 21 : 20} />
        {triggerVariant === 'text' && <ChevronDown size={15} aria-hidden />}
      </Button>
    </PickerPopover>
  );
}
