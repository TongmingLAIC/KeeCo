import { useState } from 'react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import type { AgendaRepeatRule } from '@keeco/contracts';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button, DateTimePicker, Input, Select, TextArea } from '@keeco/components/basic';

export interface ScheduleDraft {
  title: string;
  calendar: string;
  start: string;
  end: string;
  zone: string;
  location: string;
  participants: string;
  description: string;
  reminderMinutesBefore: number | null;
  repeat?: AgendaRepeatRule | null;
}

export function ScheduleFields({
  draft,
  onChange,
  disabled,
  allDay = false,
  compact = false,
  onTimeValidityChange,
  localDetails = true,
  canRepeat = false
}: {
  draft: ScheduleDraft;
  onChange: (patch: Partial<ScheduleDraft>) => void;
  disabled?: boolean;
  localDetails?: boolean;
  canRepeat?: boolean;
  compact?: boolean;
  allDay?: boolean;
  onTimeValidityChange?: (field: 'start' | 'end' | 'repeat', valid: boolean) => void;
}) {
  useInterfaceLanguage();
  const mobile = useMobileForm();
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="keeco-agenda-form-grid">
      <label className="keeco-agenda-span-2">
        {interfaceCopy('标题')}
        <Input
          size="large"
          aria-label={interfaceCopy('标题')}
          required
          maxLength={500}
          value={draft.title}
          disabled={disabled}
          onChange={(event) => onChange({ title: event.target.value })}
        />
      </label>
      {(!compact || expanded) && (
        <label className="keeco-agenda-span-2">
          {interfaceCopy('日历')}
          <Input size="large" aria-label={interfaceCopy('日历')} readOnly value={draft.calendar} />
        </label>
      )}
      <label>
        {allDay ? interfaceCopy('开始日期') : interfaceCopy('开始时间')}
        {mobile ? (
          <Input
            type={allDay ? 'date' : 'datetime-local'}
            required
            step={1}
            aria-label={allDay ? interfaceCopy('开始日期') : interfaceCopy('开始时间')}
            value={draft.start}
            disabled={disabled}
            onChange={(event) => {
              onTimeValidityChange?.('start', event.target.validity.valid);
              onChange({ start: event.target.value });
            }}
          />
        ) : (
          <DateTimePicker
            size="large"
            aria-label={allDay ? interfaceCopy('开始日期') : interfaceCopy('开始时间')}
            dateOnly={allDay}
            onValidityChange={(valid) => onTimeValidityChange?.('start', valid)}
            value={draft.start}
            disabled={disabled}
            onChange={(start) => onChange({ start })}
          />
        )}
      </label>
      <label>
        {allDay ? interfaceCopy('结束日期') : interfaceCopy('结束时间')}
        {mobile ? (
          <Input
            type={allDay ? 'date' : 'datetime-local'}
            required
            step={1}
            aria-label={allDay ? interfaceCopy('结束日期') : interfaceCopy('结束时间')}
            value={draft.end}
            disabled={disabled}
            onChange={(event) => {
              onTimeValidityChange?.('end', event.target.validity.valid);
              onChange({ end: event.target.value });
            }}
          />
        ) : (
          <DateTimePicker
            size="large"
            aria-label={allDay ? interfaceCopy('结束日期') : interfaceCopy('结束时间')}
            dateOnly={allDay}
            onValidityChange={(valid) => onTimeValidityChange?.('end', valid)}
            value={draft.end}
            disabled={disabled}
            onChange={(end) => onChange({ end })}
          />
        )}
      </label>
      {(!compact || expanded) && (
        <label>
          {interfaceCopy('时区')}
          <Input
            size="large"
            aria-label={interfaceCopy('时区')}
            required
            value={draft.zone}
            disabled={disabled || allDay}
            onChange={(event) => onChange({ zone: event.target.value })}
          />
        </label>
      )}
      <label>
        {interfaceCopy('重复')}
        {canRepeat && !allDay ? (
          <Select
            virtual={false}
            size="large"
            aria-label={interfaceCopy('重复')}
            disabled={disabled}
            value={draft.repeat?.frequency ?? 'none'}
            options={[
              { value: 'none', label: repeatLabel(null) },
              ...repeatFrequencies.map((frequency) => ({
                value: frequency,
                label: repeatLabel({ frequency, until: null })
              }))
            ]}
            onChange={(frequency: AgendaRepeatRule['frequency'] | 'none') =>
              onChange({
                repeat:
                  frequency === 'none' ? null : { frequency, until: draft.repeat?.until ?? null }
              })
            }
          />
        ) : (
          <Input
            size="large"
            aria-label={interfaceCopy('重复')}
            readOnly
            value={repeatLabel(draft.repeat)}
          />
        )}
      </label>
      {canRepeat && !allDay && draft.repeat && (
        <>
          <label className={draft.repeat.until === null ? 'keeco-agenda-span-2' : undefined}>
            {interfaceCopy('重复结束')}
            <Select
              virtual={false}
              size="large"
              aria-label={interfaceCopy('重复结束')}
              disabled={disabled}
              value={draft.repeat.until === null ? 'never' : 'date'}
              options={[
                { value: 'never', label: interfaceCopy('一直重复') },
                { value: 'date', label: interfaceCopy('在指定日期结束') }
              ]}
              onChange={(value) =>
                onChange({
                  repeat: {
                    frequency: draft.repeat!.frequency,
                    until: value === 'never' ? null : (draft.repeat!.until ?? '')
                  }
                })
              }
            />
          </label>
          {draft.repeat.until !== null && (
            <label>
              {interfaceCopy('最后重复日期')}
              <DateTimePicker
                size="large"
                dateOnly
                aria-label={interfaceCopy('最后重复日期')}
                disabled={disabled}
                value={draft.repeat.until}
                onValidityChange={(valid) => onTimeValidityChange?.('repeat', valid)}
                onChange={(until) =>
                  onChange({ repeat: { frequency: draft.repeat!.frequency, until } })
                }
              />
            </label>
          )}
        </>
      )}
      <label className="keeco-agenda-span-2">
        {interfaceCopy('地点')}
        <Input
          size="large"
          aria-label={interfaceCopy('地点')}
          maxLength={512}
          value={draft.location}
          disabled={disabled}
          onChange={(event) => onChange({ location: event.target.value })}
        />
      </label>
      {(!compact || expanded) && (
        <label>
          {interfaceCopy('参与人')}
          <Input
            size="large"
            aria-label={interfaceCopy('参与人')}
            value={draft.participants}
            maxLength={20100}
            placeholder={interfaceCopy('用顿号或逗号分隔姓名')}
            readOnly={!localDetails}
            disabled={disabled}
            onChange={(event) => onChange({ participants: event.target.value })}
          />
        </label>
      )}
      <label>
        {interfaceCopy('提醒')}
        <Select
          virtual={false}
          size="large"
          aria-label={interfaceCopy('提醒')}
          value={allDay ? 'off' : (draft.reminderMinutesBefore ?? 'off')}
          disabled={disabled || !localDetails || allDay}
          options={[
            { value: 'off', label: interfaceCopy('不提醒') },
            ...[
              ...new Set([
                0,
                5,
                10,
                15,
                30,
                60,
                1440,
                ...(draft.reminderMinutesBefore === null ? [] : [draft.reminderMinutesBefore])
              ])
            ].map((value) => ({
              value,
              label: reminderLabel(value)
            }))
          ]}
          onChange={(value) =>
            onChange({ reminderMinutesBefore: value === 'off' ? null : Number(value) })
          }
        />
      </label>
      {(!compact || expanded) && (
        <label className="keeco-agenda-span-2">
          {interfaceCopy('描述')}
          <TextArea
            aria-label={interfaceCopy('描述')}
            size="large"
            autoSize={{ minRows: 1, maxRows: 4 }}
            value={draft.description}
            maxLength={20000}
            readOnly={!localDetails}
            disabled={disabled}
            onChange={(event) => onChange({ description: event.target.value })}
          />
        </label>
      )}
      {compact && (
        <Button
          type="text"
          htmlType="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {interfaceCopy(expanded ? '收起' : '更多设置')}
        </Button>
      )}
    </div>
  );
}

export function scheduleParticipants(value: string) {
  return [
    ...new Set(
      value
        .split(/[、,，;；\n]/)
        .map((name) => name.trim())
        .filter(Boolean)
    )
  ];
}

export function reminderLabel(value: number | null | undefined) {
  if (value === null) return interfaceCopy('不提醒');
  const minutes = value ?? 5;
  if (minutes === 0) return interfaceCopy('日程开始时');
  if (minutes === 1440) return interfaceCopy('提前 1 天');
  return interfaceCopy('提前 {{count}} 分钟', { count: minutes });
}

const repeatFrequencies = ['daily', 'weekly', 'monthly'] as const;
export function repeatLabel(rule?: AgendaRepeatRule | null) {
  if (!rule) return interfaceCopy('不重复');
  return interfaceCopy({ daily: '每天', weekly: '每周', monthly: '每月' }[rule.frequency]);
}
export function invalidRepeatEnd(draft: ScheduleDraft, invalidInput?: boolean) {
  return !!(
    draft.repeat &&
    draft.repeat.until !== null &&
    (invalidInput || !draft.repeat.until || draft.repeat.until < draft.start.slice(0, 10))
  );
}
