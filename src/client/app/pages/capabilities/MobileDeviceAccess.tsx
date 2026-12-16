import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  mobileAccess,
  mobileAccessRecord,
  mobileAppRecord,
  mobileCalendarList,
  mobileDeviceAccess,
  mobileDeviceActions,
  mobileDeviceLabels,
  mobileDeviceScoped,
  mobileDeviceScopes,
  mobilePermissions,
  type MobileDeviceAction,
  type MobileDeviceScoped,
  type MobilePermission
} from '@keeco/contracts/mobile-device';
import { Button, Checkbox, Segmented, Switch } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { PluginPackage } from '../pluginLibraryPresentation';
import './MobileDeviceAccess.css';

type Scope = Record<string, unknown>;
const states = {
  granted: '已允许',
  limited: '部分允许',
  denied: '未允许',
  'not-determined': '尚未询问',
  unavailable: '此设备不支持'
} as const;
const windows = [
  [7, '7 天'],
  [30, '30 天'],
  [90, '90 天'],
  [0, '不限']
] as const;

function unique<T>(values: (T | undefined)[]) {
  return [...new Set(values.filter((value): value is T => value !== undefined))];
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : copy('手机操作未完成，请重试。');

export function deviceActionsOf(pkg: PluginPackage): MobileDeviceAction[] {
  return unique(
    (pkg.declaredCapabilities ?? []).map(
      (capability) =>
        capability.permissions.find((permission) => permission.resourceType === 'device')?.action
    )
  ).filter((action): action is MobileDeviceAction => Object.hasOwn(mobileDeviceActions, action));
}

/** Host-owned controls of a system data plugin: the system permission behind it and how far the
 * person lets it read. Both come from the plugin's declared device operations. */
export function MobileDeviceAccess({ pkg }: { pkg: PluginPackage }) {
  const client = useQueryClient();
  const actions = deviceActionsOf(pkg);
  const permissions = unique(actions.map((action) => mobileDeviceAccess[action]));
  const domains = unique(actions.map((action) => mobileDeviceScoped[action]));
  const supported = useQuery({
    queryKey: ['mobile-device', 'capabilities'],
    queryFn: ({ signal }) => mobileDeviceCapabilities(signal),
    enabled: permissions.length + domains.length > 0
  });
  const can = (action: MobileDeviceAction) => !!supported.data?.includes(action);
  const access = useQuery({
    queryKey: ['mobile-device', 'access'],
    enabled: permissions.length > 0 && can('access.read'),
    queryFn: async ({ signal }) =>
      mobileAccess.parse((await performMobileDeviceAction('access.read', {}, signal)).data).access
  });
  // The person may have changed a permission in system settings while away.
  useEffect(() => {
    const returned = () => {
      if (!document.hidden)
        void client.invalidateQueries({ queryKey: ['mobile-device', 'access'] });
    };
    document.addEventListener('visibilitychange', returned);
    return () => document.removeEventListener('visibilitychange', returned);
  }, [client]);
  const request = useMutation({
    mutationFn: (permission: MobilePermission) =>
      performMobileDeviceAction('access.request', { permission }),
    onSettled: () => client.invalidateQueries({ queryKey: ['mobile-device', 'access'] })
  });
  const rows = (access.data ?? []).filter(
    (row) => permissions.includes(row.permission) && row.state !== 'unavailable'
  );
  const scoped = can('scope.read') ? domains : [];
  if (!rows.length && !scoped.length) return null;
  return (
    <>
      {rows.length > 0 && (
        <section className="mobile-plugin-members mobile-device-access">
          <h3>{copy('系统授权')}</h3>
          <div className="mobile-directory-facts mobile-plugin-facts">
            {rows.map(({ permission, state }) => {
              const allowed = state === 'granted' || state === 'limited';
              return (
                <div key={permission}>
                  <span>
                    {copy(mobilePermissions[permission])}
                    <small data-state={state}>{copy(states[state])}</small>
                  </span>
                  {can('access.request') && (
                    <Button
                      htmlType="button"
                      type={allowed ? 'default' : 'primary'}
                      disabled={request.isPending}
                      onClick={() => request.mutate(permission)}
                    >
                      {copy(allowed ? '在系统设置中管理' : '允许访问')}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
          {request.isError && <StatusNotice tone="error">{message(request.error)}</StatusNotice>}
        </section>
      )}
      {scoped.length > 0 && (
        <section className="mobile-plugin-members mobile-device-access">
          <h3>{copy('读取范围')}</h3>
          <div className="mobile-directory-facts mobile-plugin-facts">
            {scoped.map((domain) => (
              <ScopeRows
                key={domain}
                domain={domain}
                listable={can(domain === 'notifications' ? 'apps.read' : 'calendars.read')}
                subscribable={can('signals.read')}
              />
            ))}
          </div>
          <p className="mobile-device-access-note">
            {copy('智能体只能在这个范围之内读取，不能自行放宽。')}
          </p>
        </section>
      )}
      {can('accesses.read') && <RecentAccess actions={actions} />}
    </>
  );
}

/** What agents read lately: the action, the moment and the count, never the content. */
export function RecentAccess({ actions }: { actions: MobileDeviceAction[] }) {
  const language = useInterfaceLanguage();
  const recent = useQuery({
    queryKey: ['mobile-device', 'accesses', actions],
    enabled: actions.length > 0,
    queryFn: async ({ signal }) =>
      mobileAccessRecord
        .array()
        .parse(
          (await performMobileDeviceAction('accesses.read', { actions, limit: 20 }, signal))
            .records ?? []
        )
  });
  if (!recent.data?.length) return null;
  const time = new Intl.DateTimeFormat(language, { dateStyle: 'short', timeStyle: 'short' });
  return (
    <section className="mobile-plugin-members mobile-device-access">
      <h3>{copy('最近访问')}</h3>
      <div className="mobile-directory-facts mobile-plugin-facts">
        {recent.data.map((record) => (
          <div key={record.ref}>
            <span>
              {copy(mobileDeviceLabels[record.action as MobileDeviceAction] ?? record.action)}
              <small>{time.format(new Date(record.at))}</small>
            </span>
            <strong>
              {copy(record.truncated ? '{{count}} 条，还有更多' : '{{count}} 条', {
                count: record.count
              })}
            </strong>
          </div>
        ))}
      </div>
      <p className="mobile-device-access-note">
        {copy('只记录读了什么、读了多少，不保存读到的内容。')}
      </p>
    </section>
  );
}

const arrivals = {
  sms: ['新短信到达时收下', '收到的短信会留在本机，等智能体来取，取走后不再保留'],
  calls: ['有未接来电时收下', '未接来电会留在本机，等智能体来取，取走后不再保留'],
  notifications: ['新通知到达时收下', '上面选中的应用发来的通知会留在本机，等智能体来取']
} as const;

function ScopeRows({
  domain,
  listable,
  subscribable
}: {
  domain: MobileDeviceScoped;
  listable: boolean;
  subscribable: boolean;
}) {
  const client = useQueryClient();
  const key = ['mobile-device', 'scope', domain];
  const parse = (data: unknown) =>
    mobileDeviceScopes[domain].parse((data as { scope?: unknown } | undefined)?.scope) as Scope;
  const scope = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) =>
      parse((await performMobileDeviceAction('scope.read', { domain }, signal)).data)
  });
  const save = useMutation({
    mutationFn: async (next: Scope) =>
      parse((await performMobileDeviceAction('scope.write', { domain, scope: next })).data),
    onSuccess: (saved) => client.setQueryData(key, saved)
  });
  const [choosing, setChoosing] = useState(false);
  if (!scope.data)
    return scope.isError ? (
      <div>
        <StatusNotice tone="error">{message(scope.error)}</StatusNotice>
      </div>
    ) : null;
  const value = scope.data;
  const busy = save.isPending;
  const set = (change: Scope) => {
    const next = { ...value, ...change };
    for (const name of Object.keys(next)) if (next[name] === undefined) delete next[name];
    save.mutate(next);
  };
  const calendars = Array.isArray(value.calendars) ? (value.calendars as string[]) : undefined;
  const apps = Array.isArray(value.apps) ? (value.apps as string[]) : [];
  const arrival = subscribable && Object.hasOwn(arrivals, domain) && arrivals[domain as 'sms'];
  return (
    <>
      {(domain === 'sms' || domain === 'calls') && (
        <div>
          <span>{copy(domain === 'sms' ? '短信回看时间' : '通话记录回看时间')}</span>
          <Segmented
            disabled={busy}
            value={typeof value.days === 'number' ? value.days : 0}
            options={windows.map(([days, label]) => ({ value: days, label: copy(label) }))}
            onChange={(days) => set({ days: days || undefined })}
          />
        </div>
      )}
      {domain === 'sms' && (
        <div>
          <span>
            {copy('只读服务类号码')}
            <small>{copy('快递、银行、出行这类通知号码，不含个人之间的往来短信')}</small>
          </span>
          <Switch
            aria-label={copy('只读服务类号码')}
            disabled={busy}
            checked={value.serviceOnly === true}
            onChange={(serviceOnly) => set({ serviceOnly })}
          />
        </div>
      )}
      {domain === 'location' && (
        <div>
          <span>
            {copy('位置精度')}
            <small>{copy('大致位置约精确到 1 公里')}</small>
          </span>
          <Segmented
            disabled={busy}
            value={value.approximate === true ? 'approximate' : 'precise'}
            options={[
              { value: 'approximate', label: copy('大致') },
              { value: 'precise', label: copy('精确') }
            ]}
            onChange={(precision) => set({ approximate: precision === 'approximate' })}
          />
        </div>
      )}
      {domain === 'calendar' && (
        <div>
          <span>{copy('可读取的日历')}</span>
          {listable ? (
            <Button
              htmlType="button"
              type="link"
              inline
              aria-haspopup="dialog"
              onClick={() => setChoosing(true)}
            >
              {calendars
                ? copy('已选 {{count}} 个', { count: calendars.length })
                : copy('全部日历')}
            </Button>
          ) : (
            <strong>{copy('全部日历')}</strong>
          )}
        </div>
      )}
      {domain === 'notifications' && (
        <div>
          <span>
            {copy('可读取的应用')}
            <small>{copy('只有选中的应用发来的通知能被读取')}</small>
          </span>
          {listable ? (
            <Button
              htmlType="button"
              type="link"
              inline
              aria-haspopup="dialog"
              onClick={() => setChoosing(true)}
            >
              {apps.length ? copy('已选 {{count}} 个', { count: apps.length }) : copy('尚未选择')}
            </Button>
          ) : (
            <strong>{copy('已选 {{count}} 个', { count: apps.length })}</strong>
          )}
        </div>
      )}
      {arrival && (
        <div>
          <span>
            {copy(arrival[0])}
            <small>{copy(arrival[1])}</small>
          </span>
          <Switch
            aria-label={copy(arrival[0])}
            disabled={busy}
            checked={value.subscribed === true}
            onChange={(subscribed) => set({ subscribed: subscribed || undefined })}
          />
        </div>
      )}
      {save.isError && (
        <div>
          <StatusNotice tone="error">{message(save.error)}</StatusNotice>
        </div>
      )}
      {choosing && domain === 'calendar' && (
        <DeviceChoice
          title={copy('可读取的日历')}
          all={copy('全部日历')}
          selected={calendars}
          load={async (signal) =>
            mobileCalendarList
              .array()
              .parse(
                (await performMobileDeviceAction('calendars.read', { limit: 100 }, signal))
                  .records ?? []
              )
              .map((calendar) => ({
                ref: calendar.ref,
                title: calendar.title,
                detail: calendar.account
              }))
          }
          onClose={() => setChoosing(false)}
          onSave={(next) => {
            set({ calendars: next });
            setChoosing(false);
          }}
        />
      )}
      {choosing && domain === 'notifications' && (
        <DeviceChoice
          title={copy('可读取的应用')}
          selected={apps}
          load={async (signal) => {
            const found: { ref: string; title: string }[] = [];
            for (let cursor: string | undefined, page = 0; page < 5; page += 1) {
              const result = await performMobileDeviceAction(
                'apps.read',
                { limit: 100, ...(cursor ? { cursor } : {}) },
                signal
              );
              for (const app of mobileAppRecord.array().parse(result.records ?? []))
                found.push({ ref: app.ref, title: app.name });
              cursor = result.cursor;
              if (!cursor) break;
            }
            return found;
          }}
          onClose={() => setChoosing(false)}
          onSave={(next) => {
            set({ apps: next ?? [] });
            setChoosing(false);
          }}
        />
      )}
    </>
  );
}

type Choice = { ref: string; title: string; detail?: string | undefined };

/** Picks among what the device lists. With `all`, choosing nothing in particular means every one. */
export function DeviceChoice({
  title,
  all,
  empty,
  selected,
  load,
  onClose,
  onSave
}: {
  title: string;
  all?: string;
  empty?: string;
  selected: string[] | undefined;
  load: (signal: AbortSignal) => Promise<Choice[]>;
  onClose: () => void;
  onSave: (chosen: string[] | undefined) => void;
}) {
  const [chosen, setChosen] = useState(all ? selected : (selected ?? []));
  const list = useQuery({
    queryKey: ['mobile-device', 'choice', title],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => load(signal)
  });
  return (
    <BottomSheet
      className="keeco-sheet-actions keeco-sheet-form"
      title={title}
      open
      onClose={onClose}
      footer={
        <Button mobileAction="primary" block disabled={!list.data} onClick={() => onSave(chosen)}>
          {copy('完成')}
        </Button>
      }
    >
      <div className="mobile-device-calendars">
        {all && (
          <label>
            <span>{all}</span>
            <Switch
              aria-label={all}
              checked={!chosen}
              onChange={(every) => setChosen(every ? undefined : [])}
            />
          </label>
        )}
        {list.isError && <StatusNotice tone="error">{message(list.error)}</StatusNotice>}
        {empty && list.data?.length === 0 && <StatusNotice>{empty}</StatusNotice>}
        {chosen &&
          list.data?.map((item) => (
            <label key={item.ref}>
              <span>
                {item.title}
                {item.detail && <small>{item.detail}</small>}
              </span>
              <Checkbox
                checked={chosen.includes(item.ref)}
                onChange={(event) =>
                  setChosen(
                    event.target.checked
                      ? [...chosen, item.ref]
                      : chosen.filter((ref) => ref !== item.ref)
                  )
                }
              />
            </label>
          ))}
      </div>
    </BottomSheet>
  );
}
