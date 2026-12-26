import { useMutation } from '@tanstack/react-query';
import { ChevronRight, X } from 'lucide-react';
import { useId, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { SettingsRow, SettingsSection } from '@keeco/components/advanced';
import { Button, IconButton, Input, ListItemButton, Select, Switch } from '@keeco/components/basic';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiCommand } from '@keeco/shared/api/client';
import { useNativeOverlayBackClaim } from '@keeco/shared/hooks/useNativeBackIntent';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { currentTimezone, timezoneLabel } from '@keeco/shared/timezoneLabel';
import { keePath } from './workspace';
import type { AttentionTask, KeeActivityPage, KeeBinding, QuietHours } from './workspace';

function SettingsLinkRow({
  to,
  label,
  value,
  onOpen
}: {
  to: string;
  label: string;
  value?: string;
  onOpen?: () => void;
}) {
  if (onOpen)
    return (
      <ListItemButton variant="row" className="kee-settings-link" onClick={onOpen}>
        <span>{label}</span>
        {value && <span className="kee-settings-value">{value}</span>}
        <ChevronRight size={16} aria-hidden />
      </ListItemButton>
    );
  return (
    <Link className="kee-settings-link" to={to}>
      <span>{label}</span>
      {value && <span className="kee-settings-value">{value}</span>}
      <ChevronRight size={16} aria-hidden />
    </Link>
  );
}

function SettingPopover({
  title,
  value,
  iconLabel,
  wide = false,
  open: controlledOpen,
  onOpenChange,
  children
}: {
  title: string;
  value?: string;
  iconLabel?: string;
  wide?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const id = useId();
  const headingId = id + '-heading';
  const [visible, setVisible] = useState(false);
  const open = controlledOpen ?? visible;
  const setOpen = onOpenChange ?? setVisible;
  const trigger = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  function dismiss() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  useNativeOverlayBackClaim(open, dismiss);

  const triggerProps = {
    ref: (element: HTMLElement | null) => {
      trigger.current = element;
    },
    'aria-haspopup': 'dialog' as const,
    'aria-expanded': open,
    'aria-controls': open ? id : undefined
  };
  const chevron = <ChevronRight size={16} aria-hidden />;

  return (
    <PickerPopover
      rootClassName="kee-settings-popup"
      overlaySize={wide ? 'standard' : 'compact'}
      open={open}
      onOpenChange={(next) => {
        if (!next && document.activeElement === document.body) dismiss();
        else setOpen(next);
      }}
      trigger="click"
      placement="bottomRight"
      afterOpenChange={(next) => {
        if (next) heading.current?.focus({ preventScroll: true });
      }}
      content={
        <PickerPopoverDialog
          id={id}
          aria-labelledby={headingId}
          className="kee-settings-popover"
          onDismiss={dismiss}
          onBlur={(event) => {
            const target = event.relatedTarget;
            if (target && target !== trigger.current && !event.currentTarget.contains(target)) {
              setOpen(false);
            }
          }}
        >
          <header className="kee-settings-popover-heading">
            <h3 id={headingId} tabIndex={-1} ref={heading}>
              {title}
            </h3>
            <IconButton label={copy('关闭')} icon={<X size={16} aria-hidden />} onClick={dismiss} />
          </header>
          <div className="kee-settings-popover-body" tabIndex={wide ? 0 : undefined}>
            {children}
          </div>
        </PickerPopoverDialog>
      }
    >
      {iconLabel ? (
        <IconButton {...triggerProps} label={iconLabel} icon={chevron} active={open} />
      ) : (
        <ListItemButton {...triggerProps} variant="row" className="kee-settings-popover-trigger">
          <span>{title}</span>
          {value && <span className="kee-settings-value">{value}</span>}
          {chevron}
        </ListItemButton>
      )}
    </PickerPopover>
  );
}

function QuietHoursFields({
  hours,
  save,
  saving
}: {
  hours: QuietHours | null;
  save: (value: QuietHours | null) => void;
  saving: boolean;
}) {
  const [start, setStart] = useState(hours?.start ?? '22:00');
  const [end, setEnd] = useState(hours?.end ?? '08:00');
  const timeZone = hours?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return (
    <>
      <div className="kee-settings-fields">
        <label>
          {copy('开始时间')}
          <Input
            type="time"
            value={start}
            disabled={saving}
            onChange={(event) => setStart(event.target.value)}
          />
        </label>
        <label>
          {copy('结束时间')}
          <Input
            type="time"
            value={end}
            disabled={saving}
            onChange={(event) => setEnd(event.target.value)}
          />
        </label>
      </div>
      <p className="kee-settings-value kee-settings-time-zone">{timeZone}</p>
      <div className="kee-settings-popover-actions">
        {hours && (
          <Button disabled={saving} onClick={() => save(null)}>
            {copy('停用')}
          </Button>
        )}
        <Button
          type="primary"
          disabled={!start || !end || start === end}
          loading={saving}
          onClick={() => save({ start, end, timeZone })}
        >
          {copy('保存')}
        </Button>
      </div>
    </>
  );
}

function AttentionSetting({
  task,
  rating,
  onSave
}: {
  task: AttentionTask;
  rating?: KeeActivityPage['ratings'][number];
  onSave: () => unknown;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const initial = task.budget?.maxCalls ?? 1;
  const [draft, setDraft] = useState({ digest: task.definitionDigest, calls: String(initial) });
  const calls = draft.digest === task.definitionDigest ? draft.calls : String(initial);
  const guard = { id: task.id, expectedDefinitionDigest: task.definitionDigest };
  const deviceZone = currentTimezone();
  const daily = task.schedule.kind === 'daily';
  // Bundled daily items are provisioned in UTC before any device is known.
  const unlocalized = daily && task.schedule.timezone === 'UTC' && deviceZone !== 'UTC';
  const localize = () =>
    apiCommand<{ definitionDigest: string }>('/api/v1/automation-tasks/update', {
      ...guard,
      patchFields: ['schedule'],
      schedule: { ...task.schedule, timezone: deviceZone }
    });
  const update = useMutation({
    mutationFn: async (
      change:
        | { enabled: boolean }
        | { maxCalls: number }
        | { reviewMode: NonNullable<AttentionTask['reviewMode']> }
        | { localize: true }
    ) => {
      if ('localize' in change) return localize();
      if ('enabled' in change)
        return apiCommand('/api/v1/automation-tasks/enablement', {
          id: task.id,
          expectedDefinitionDigest:
            change.enabled && unlocalized
              ? (await localize()).definitionDigest
              : task.definitionDigest,
          enabled: change.enabled
        });
      return apiCommand('/api/v1/automation-tasks/update', {
        ...guard,
        ...('reviewMode' in change
          ? { patchFields: ['reviewMode'], ...change }
          : { patchFields: ['budget'], budget: { ...task.budget, maxCalls: change.maxCalls } })
      });
    },
    onSettled: async () => {
      await onSave();
    }
  });
  const limit = Number(calls);
  const pending = update.isPending ? update.variables : undefined;
  const error = update.isError && (
    <StatusNotice tone="error">{copy('留意项更新失败，请重试。')}</StatusNotice>
  );
  const errorInPopover =
    detailsOpen &&
    update.variables &&
    ('maxCalls' in update.variables || 'reviewMode' in update.variables);
  const description = [
    daily &&
      task.schedule.time &&
      copy('每天 {{time}}（{{zone}}）', {
        time: task.schedule.time,
        zone: timezoneLabel(task.schedule.timezone)
      }),
    task.reviewMode && copy(task.reviewMode === 'draft' ? '备好' : '提醒'),
    copy('每次最多 {{count}} 次调用', { count: initial }),
    rating?.total
      ? copy('采纳 {{v0}}%', { v0: Math.round((100 * rating.adopted) / rating.total) })
      : undefined
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <li aria-label={task.name}>
      <SettingsRow
        label={
          <Link
            className="kee-settings-task-link"
            to={'/automations/' + encodeURIComponent(task.id)}
          >
            {task.name}
          </Link>
        }
        description={description}
      >
        <div className="kee-settings-task-actions">
          <Switch
            className="kee-settings-switch"
            aria-label={task.name}
            checked={task.enabled}
            disabled={update.isPending}
            loading={pending && 'enabled' in pending}
            onChange={(enabled) => update.mutate({ enabled })}
          />
          <SettingPopover
            title={task.name}
            iconLabel={copy('处理方式与预算')}
            open={detailsOpen}
            onOpenChange={setDetailsOpen}
          >
            <div className="kee-settings-fields">
              {task.reviewMode && (
                <label>
                  {copy('处理级别')}
                  <Select
                    aria-label={copy('处理级别')}
                    disabled={update.isPending}
                    value={task.reviewMode}
                    options={[
                      { value: 'remind', label: copy('提醒') },
                      { value: 'draft', label: copy('备好') }
                    ]}
                    onChange={(reviewMode) => update.mutate({ reviewMode })}
                  />
                </label>
              )}
              <label>
                {copy('单次调用预算')}
                <Input
                  type="number"
                  min={1}
                  max={24}
                  value={calls}
                  disabled={update.isPending}
                  onChange={(event) =>
                    setDraft({ digest: task.definitionDigest, calls: event.target.value })
                  }
                />
              </label>
            </div>
            <div className="kee-settings-popover-actions">
              <Button
                type="primary"
                loading={pending && 'maxCalls' in pending}
                disabled={
                  update.isPending ||
                  !Number.isInteger(limit) ||
                  limit < 1 ||
                  limit > 24 ||
                  limit === initial
                }
                onClick={() => update.mutate({ maxCalls: limit })}
              >
                {copy('保存预算')}
              </Button>
            </div>
            {errorInPopover && error}
          </SettingPopover>
        </div>
      </SettingsRow>
      {unlocalized && task.enabled && (
        <StatusNotice
          tone="warning"
          actions={
            <Button
              loading={pending && 'localize' in pending}
              disabled={update.isPending}
              onClick={() => update.mutate({ localize: true })}
            >
              {copy('改用本机时区')}
            </Button>
          }
        >
          {copy('这一项按 UTC 时间触发，与本机时区（{{zone}}）不同。', {
            zone: timezoneLabel(deviceZone)
          })}
        </StatusNotice>
      )}
      {rating?.suggestAdjustment && (
        <StatusNotice tone="warning">{copy('近三次反馈均为忽略。可以关闭这项提醒。')}</StatusNotice>
      )}
      {!errorInPopover && error}
    </li>
  );
}

export function KeeSettings({
  feishu,
  feishuEnabled,
  resident,
  modelLabel,
  ratings,
  changeStatus,
  savingStatus,
  failedStatus,
  saveQuietHours,
  savingQuietHours,
  failedQuietHours,
  refresh,
  onOpenView
}: {
  feishu?: ReactNode;
  feishuEnabled?: boolean | undefined;
  resident: KeeBinding;
  modelLabel: string;
  ratings: KeeActivityPage['ratings'] | undefined;
  changeStatus: (value: KeeBinding['status']) => void;
  savingStatus: boolean;
  failedStatus: boolean;
  saveQuietHours: (value: QuietHours | null) => void;
  savingQuietHours: boolean;
  failedQuietHours: boolean;
  refresh: () => unknown;
  onOpenView?: (view: 'memory') => void;
}) {
  const statusId = useId();
  const [quietHoursOpen, setQuietHoursOpen] = useState(false);
  const paused = resident.status === 'paused';
  const hours = resident.quietHours;
  const total = resident.attention.length + Number(feishuEnabled !== undefined);
  const totalEnabled =
    resident.attention.filter((task) => task.enabled).length + Number(feishuEnabled === true);
  const feedback = new Map(ratings?.map((row) => [row.taskId, row]));
  const quietHoursError = failedQuietHours && (
    <StatusNotice tone="error">{copy('免打扰设置保存失败，请重试。')}</StatusNotice>
  );
  return (
    <div className="kee-dashboard kee-settings">
      <SettingsSection className="kee-settings-group" title={copy('运行与模型')}>
        <div>
          <SettingsRow
            label={copy('后台运行')}
            htmlFor={statusId}
            description={copy(paused ? '后台运行已暂停' : '暂停后仍可与 KeeBot 对话。')}
          >
            <Switch
              id={statusId}
              className="kee-settings-switch"
              checked={!paused}
              loading={savingStatus}
              onChange={(enabled) => changeStatus(enabled ? 'active' : 'paused')}
            />
          </SettingsRow>
          {failedStatus && (
            <StatusNotice tone="error">{copy('状态更改失败，请重试。')}</StatusNotice>
          )}
        </div>
        <SettingsLinkRow to="/settings/models" label={copy('模型')} value={modelLabel} />
        <SettingsLinkRow
          to={keePath('memory')}
          label={copy('记住的事')}
          value={copy('查看记忆')}
          onOpen={onOpenView ? () => onOpenView('memory') : undefined}
        />
      </SettingsSection>
      <SettingsSection className="kee-settings-group" title={copy('通知与权限')}>
        <div>
          <SettingPopover
            title={copy('免打扰')}
            value={hours ? hours.start + ' – ' + hours.end : copy('未设置')}
            open={quietHoursOpen}
            onOpenChange={setQuietHoursOpen}
          >
            <QuietHoursFields
              key={JSON.stringify(hours)}
              hours={hours}
              save={saveQuietHours}
              saving={savingQuietHours}
            />
            {quietHoursOpen && quietHoursError}
          </SettingPopover>
          {!quietHoursOpen && quietHoursError}
        </div>
        <SettingsLinkRow to="/notifications" label={copy('通知')} />
        <SettingsLinkRow to="/permission-control" label={copy('权限')} />
      </SettingsSection>
      <SettingsSection
        className="kee-settings-group"
        title={
          <>
            <span>{copy('留意项')}</span>
            {total > 0 && (
              <span className="kee-settings-value">
                {copy('{{enabled}} / {{total}} 已启用', {
                  enabled: totalEnabled,
                  total
                })}
              </span>
            )}
          </>
        }
      >
        {feishu}
        {resident.attention.length ? (
          <ul className="kee-settings-attention-list" role="list">
            {resident.attention.map((task) => (
              <AttentionSetting
                key={task.id}
                task={task}
                rating={feedback.get(task.id)}
                onSave={refresh}
              />
            ))}
          </ul>
        ) : feishu ? null : (
          <p className="kee-card-state">{copy('自动化暂时不可用')}</p>
        )}
      </SettingsSection>
      <SettingsSection className="kee-settings-group" title={copy('版本与指令')}>
        <SettingsRow label={copy('版本')}>
          <span className="kee-settings-value">{resident.version}</span>
        </SettingsRow>
        <SettingPopover title={copy('指令')} wide>
          <p className="kee-settings-instruction">{resident.instructions}</p>
        </SettingPopover>
        {resident.skills.map((skill) => (
          <SettingPopover title={skill.title ?? skill.name} key={skill.name} wide>
            {skill.description && (
              <p className="kee-settings-skill-description">{skill.description}</p>
            )}
            <p className="kee-settings-instruction">{skill.instruction}</p>
          </SettingPopover>
        ))}
      </SettingsSection>
    </div>
  );
}
