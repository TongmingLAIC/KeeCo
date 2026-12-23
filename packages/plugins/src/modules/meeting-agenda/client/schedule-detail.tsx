import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import { AddToPhoneCalendar } from './mobile-agenda';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useRef, useState } from 'react';
import { Button, Drawer, Dropdown, Modal } from '@keeco/components/basic';
import { createClientIdempotencyKey } from '@keeco/shared/api';
import { CalendarDays, Clock, MapPin, Repeat, Folder, Hash } from 'lucide-react';
import type { AgendaEvent, AgendaSource, AgendaSeriesScope } from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api/client';
import { repeatLabel } from './schedule-fields';
import { SeriesScopeDialog } from './series-scope';
import { AgendaTodoBacklinks } from './todo-backlinks';
import { OpenMeetingButton } from './open-meeting';
import type { AgendaRecordingRequest } from './recording-request';
import {
  agendaSourceName,
  agendaZoneCaption,
  detailWhen,
  eventZone,
  observedLabel,
  reminderLabel
} from './schedule-format';

export function ScheduleDetail({
  event,
  source,
  due,
  busy,
  canOpenSession,
  canAddToPhone = false,
  sessionDisabled = false,
  onClose,
  onEdit,
  onOpenSession,
  onChanged,
  meeting
}: {
  event: AgendaEvent;
  source?: AgendaSource;
  due: boolean;
  busy: boolean;
  canOpenSession: boolean;
  canAddToPhone?: boolean;
  sessionDisabled?: boolean;
  onClose: () => void;
  onEdit: () => void;
  onOpenSession: () => void;
  onChanged: () => Promise<void>;
  meeting?: {
    disabled: boolean;
    nativeLaunch?: boolean;
    assertActive: () => void;
    onRecord?: (sessionId: string, request: AgendaRecordingRequest) => void;
  };
}) {
  useInterfaceLanguage();
  const zone = eventZone(event);
  const created = observedLabel(event.observedAt, zone.zone);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [working, setWorking] = useState(false);
  const deleteKey = useRef(createClientIdempotencyKey('agenda-delete'));
  const local = source?.provider === 'keeco';
  const locked = busy || working;
  const mobile = useMobileForm();
  const edit = (
    <Button
      type="primary"
      mobileAction={mobile ? 'primary' : undefined}
      disabled={locked || event.status === 'cancelled'}
      onClick={onEdit}
    >
      {interfaceCopy('编辑')}
    </Button>
  );
  async function remove(scope?: AgendaSeriesScope) {
    if (locked) return;
    setWorking(true);
    setError('');
    try {
      await apiCommand('/api/v1/meeting-agenda', {
        action: 'mutate-event',
        sourceId: event.sourceId,
        eventId: event.id,
        mutation: {
          kind: 'delete',
          commandKey: scope ? deleteKey.current + ':' + scope : deleteKey.current,
          ...(scope ? { scope } : {}),
          expectedRevisionAt: event.revisionAt
        }
      });
      setConfirm(false);
      await onChanged();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '取消失败。');
    } finally {
      setWorking(false);
    }
  }
  async function dismiss() {
    if (locked) return;
    setWorking(true);
    setError('');
    try {
      await apiCommand('/api/v1/meeting-agenda', {
        action: 'dismiss',
        eventId: event.id,
        until: new Date(Date.now() + 10 * 60_000).toISOString()
      });
      await onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提醒更新失败。');
    } finally {
      setWorking(false);
    }
  }
  return (
    <>
      <Drawer
        open
        title={interfaceCopy('日程详情')}
        overlaySize="form"
        rootClassName={mobile ? 'mobile-agenda-detail' : undefined}
        classNames={mobile ? { body: 'mobile-agenda-detail-body' } : {}}
        footer={mobile ? <div className="mobile-agenda-actions">{edit}</div> : undefined}
        onClose={() => !locked && onClose()}
      >
        <div className="keeco-agenda-detail">
          <h2>
            {mobile && <SpectrumIcon name="calendar" size={36} fitArtwork aria-hidden />}
            {event.title}
          </h2>
          {event.calendarMissing ? (
            // The agenda card labels an event whose calendar was removed
            // 暂不可用; the detail must not read as if it were still reachable.
            <StatusNotice as="p" tone="warning" role="status">
              {interfaceCopy('暂不可用')}
            </StatusNotice>
          ) : (
            event.status === 'cancelled' && (
              // The agenda card and list label a cancelled event 已取消; the
              // detail must not read as if the event were still scheduled.
              <StatusNotice as="p" tone="warning" role="status">
                {interfaceCopy('已取消')}
              </StatusNotice>
            )
          )}
          <div className="keeco-agenda-detail-actions">
            {!mobile && edit}
            {mobile && canAddToPhone && <AddToPhoneCalendar event={event} disabled={locked} />}
            {canOpenSession && (
              <Button
                variant="outlined"
                disabled={locked || sessionDisabled}
                onClick={onOpenSession}
              >
                {interfaceCopy('打开会话')}
              </Button>
            )}
            {event.joinUrl && meeting && (
              <OpenMeetingButton
                eventId={event.id}
                disabled={meeting.disabled || locked}
                nativeLaunch={meeting.nativeLaunch}
                title={event.title}
                onRecord={meeting.onRecord}
                assertActive={meeting.assertActive}
              />
            )}
            {mobile ? (
              <>
                {due && (
                  <Button disabled={locked} onClick={() => void dismiss()}>
                    {interfaceCopy('10 分钟后提醒')}
                  </Button>
                )}
                {local && event.status !== 'cancelled' && (
                  <Button type="text" disabled={locked} onClick={() => setConfirm(true)}>
                    {interfaceCopy('取消日程')}
                  </Button>
                )}
              </>
            ) : (
              <Dropdown
                menu={{
                  items: [
                    {
                      key: 'dismiss',
                      label: interfaceCopy('10 分钟后提醒'),
                      disabled: !due || locked
                    },
                    {
                      key: 'cancel',
                      label: interfaceCopy('取消日程'),
                      danger: true,
                      disabled: !local || locked || event.status === 'cancelled'
                    }
                  ],
                  onClick: ({ key }) => {
                    if (key === 'dismiss') void dismiss();
                    if (key === 'cancel') setConfirm(true);
                  }
                }}
              >
                <Button aria-label={interfaceCopy('更多')} disabled={locked}>
                  ···
                </Button>
              </Dropdown>
            )}
          </div>
          <dl className="keeco-agenda-properties">
            <div>
              <dt>
                <CalendarDays size={20} aria-hidden />
                {interfaceCopy('时间')}
              </dt>
              <dd>{detailWhen(event, zone.zone)}</dd>
            </div>
            <div>
              <dt>
                <Clock size={20} aria-hidden />
                {interfaceCopy('时区')}
              </dt>
              <dd>{agendaZoneCaption(zone)}</dd>
            </div>
            <div>
              <dt>
                <MapPin size={20} aria-hidden />
                {interfaceCopy('地点')}
              </dt>
              <dd>
                {event.location?.name || event.location?.address || interfaceCopy('未设置')}
                {/* A provider or personal entry may carry a street address
                    alongside the place name; show it on its own line. */}
                {event.location?.name && event.location?.address ? (
                  <span className="keeco-agenda-detail-address">{event.location.address}</span>
                ) : null}
              </dd>
            </div>
            {event.meetingCode && (
              <div>
                <dt>
                  <Hash size={20} strokeWidth={1.75} aria-hidden />
                  {interfaceCopy('会议号')}
                </dt>
                <dd>{event.meetingCode}</dd>
              </div>
            )}
            <div>
              <dt>
                <Folder size={20} strokeWidth={1.75} aria-hidden />
                {interfaceCopy('来源')}
              </dt>
              <dd>{source ? agendaSourceName(source) : interfaceCopy('来源不可用')}</dd>
            </div>
            <div>
              <dt>
                <Folder size={20} strokeWidth={1.75} aria-hidden />
                {interfaceCopy('记录方式')}
              </dt>
              <dd>
                {/* The agenda card labels a hand-entered event 手动整理 and a
                    notification one 来自通知; the detail must not drop how the
                    event was captured. */}
                {event.evidence === 'manual'
                  ? interfaceCopy('手动整理')
                  : event.evidence === 'notification'
                    ? interfaceCopy('来自通知')
                    : interfaceCopy('日历同步')}
              </dd>
            </div>
            <div>
              <dt>
                <Repeat size={20} aria-hidden />
                {interfaceCopy('重复')}
              </dt>
              <dd>
                {repeatLabel(event.recurrence?.rule)}
                {event.recurrence?.rule?.until &&
                  ' · ' + interfaceCopy('重复至 {{date}}', { date: event.recurrence.rule.until })}
              </dd>
            </div>
          </dl>
          <section>
            <h3>{interfaceCopy('参与人')}</h3>
            <p>{event.participants?.join('、') || interfaceCopy('无')}</p>
          </section>
          <section>
            <h3>{interfaceCopy('描述')}</h3>
            <p className="keeco-agenda-description">
              {event.description || interfaceCopy('暂无描述')}
            </p>
          </section>
          <section>
            <h3>{interfaceCopy('提醒')}</h3>
            <p>
              {event.allDay ? interfaceCopy('不提醒') : reminderLabel(event.reminderMinutesBefore)}
            </p>
          </section>
          <section>
            <h3>{interfaceCopy('关联内容')}</h3>
            <AgendaTodoBacklinks
              eventId={event.id}
              empty={event.meetingBinding?.state === 'ready' ? null : <p>{interfaceCopy('无')}</p>}
            />
            {event.meetingBinding?.state === 'ready' && (
              <Button type="text" disabled={sessionDisabled} onClick={onOpenSession}>
                {interfaceCopy('查看会议记录')}
              </Button>
            )}
          </section>
          {error && !confirm && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
          {created && (
            <p className="keeco-agenda-created">
              {interfaceCopy('创建于')} {created}
            </p>
          )}
        </div>
      </Drawer>
      {confirm && event.recurrence ? (
        <SeriesScopeDialog
          deleting
          busy={working}
          error={error}
          onClose={() => {
            setConfirm(false);
            setError('');
          }}
          onConfirm={remove}
        />
      ) : (
        <Modal
          open={confirm}
          title={interfaceCopy('取消日程？')}
          okText="取消日程"
          okButtonProps={{ danger: true }}
          confirmLoading={working}
          onCancel={() => !working && setConfirm(false)}
          onOk={() => void remove()}
        >
          {interfaceCopy('已关联的待办会保留。')}
          {error && (
            <StatusNotice as="p" tone="error" role="alert">
              {error}
            </StatusNotice>
          )}
        </Modal>
      )}
    </>
  );
}
