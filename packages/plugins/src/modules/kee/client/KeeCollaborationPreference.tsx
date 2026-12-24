import { useId } from 'react';
import type { PersonalMemoryEntry } from '@keeco/contracts';
import { parseCollaborationPreference } from '@keeco/shared/pluginUI/memoryPreferences';
import { MultilineInput, Radio, TextInput } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { languageOptions, type LanguageCode } from '@keeco/shared/i18n';

const styles = [
  ['直接起草', '先给我一版可修改的草稿，标出还需核实的内容。'],
  ['一起推敲', '先列出关键分歧，和我比较不同方案的取舍。'],
  ['给出判断', '先说你的建议，再说明依据和可能改变结论的条件。'],
  ['引导思考', '每次只问一个关键问题，等我想清楚再继续。'],
  ['检查现稿', '保留我的原意，按影响大小指出问题并给出修改建议。'],
  ['持续跟进', '先确认要跟进的结果和时间，遇到阻碍或有结果时再提醒我。'],
  ['自定义', '']
] as const;

type Preference = {
  scene: string;
  style?: number;
  language?: LanguageCode;
  drafts: Record<number, string>;
};

export function collaborationDraft(entry?: PersonalMemoryEntry): Preference | undefined {
  if (!entry) return { scene: '', drafts: {} };
  const parsed = parseCollaborationPreference?.(entry);
  if (!parsed) return;
  const { scene, label: method, details } = parsed;
  for (const { value: language } of languageOptions) {
    const style = styles.findIndex(([label]) => copy(label, {}, language) === method);
    if (style < 0) continue;
    const draft = { scene, language, style, drafts: { [style]: details } };
    if (preferenceText(draft) === entry.text) return draft;
  }
}

function heading({ scene, style, language }: Preference) {
  if (style === undefined) return '';
  return ['KeeBot', scene.trim(), copy(styles[style]![0], {}, language)].join(' · ') + '\n\n';
}

export function preferenceText(value: Preference) {
  const { scene, style, drafts } = value;
  if (!scene.trim() || style === undefined || !drafts[style]?.trim()) return '';
  return heading(value) + drafts[style].trim();
}

export function KeeCollaborationPreference({
  value,
  onChange,
  disabled
}: {
  value: Preference;
  onChange: (value: Preference) => void;
  disabled: boolean;
}) {
  const groupId = useId();
  const { style, drafts } = value;
  const available = 8000 - heading(value).length;
  return (
    <div className="kee-memory-fields">
      <label>
        {copy('适用场景')}
        <TextInput
          value={value.scene}
          placeholder={copy('例如，准备每周项目汇报')}
          maxLength={160}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, scene: event.target.value })}
        />
      </label>
      <span id={groupId}>{copy('协作方式')}</span>
      <Radio.Group
        className="kee-collaboration-options"
        aria-labelledby={groupId}
        value={style}
        disabled={disabled}
        options={styles.map(([label], index) => ({ label: copy(label), value: index }))}
        onChange={(event) => {
          const next = event.target.value as number;
          onChange({
            ...value,
            style: next,
            drafts: {
              ...drafts,
              [next]:
                drafts[next] ?? (styles[next]![1] ? copy(styles[next]![1], {}, value.language) : '')
            }
          });
        }}
      />
      {style !== undefined && (
        <label>
          {copy('具体做法')}
          <MultilineInput
            value={drafts[style]}
            maxLength={available}
            showCount={drafts[style]!.length >= available}
            disabled={disabled}
            rows={3}
            onChange={(event) =>
              onChange({ ...value, drafts: { ...drafts, [style]: event.target.value } })
            }
          />
        </label>
      )}
      <p className="kee-settings-value">{copy('保存为个人偏好，不会启动任务或授予权限。')}</p>
    </div>
  );
}
