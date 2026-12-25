import { useEffect, useRef, useState } from 'react';
import { Button, DateTimePicker, Input, Modal, StatusNotice } from '@keeco/components/basic';
import type { MeetingDigest, SessionMeeting } from '@keeco/contracts';
import { useAuth } from '@keeco/shared/auth';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { systemReminders, type SystemReminders } from '@keeco/shared/pluginUI/systemReminders';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './MeetingActionTodo.css';

/** One read per visible meeting. The buttons stay away where this computer keeps no reminders. */
export function useSystemReminders(wanted: boolean) {
  const { user } = useAuth();
  const needed = wanted && hostCapability('systemReminders', user);
  const [offered, setOffered] = useState(false);
  useEffect(() => {
    setOffered(false);
    if (!needed || !systemReminders) return;
    const controller = new AbortController();
    void systemReminders.offered(controller.signal).then((value) => {
      if (!controller.signal.aborted) setOffered(value);
    });
    return () => controller.abort();
  }, [needed]);
  return needed && offered ? systemReminders : undefined;
}

export function MeetingActionTodo({
  meeting,
  index,
  reminders
}: {
  meeting: SessionMeeting;
  index: number;
  reminders: SystemReminders | undefined;
}) {
  useInterfaceLanguage();
  const [preview, setPreview] = useState(false);
  const [added, setAdded] = useState(false);
  const point = meeting.digest?.actions[index];
  if (!reminders || !point) return null;
  if (added) return <span role="status">{interfaceCopy('已加入系统“提醒事项”')}</span>;
  return (
    <div>
      <Button type="text" onClick={() => setPreview(true)}>
        {interfaceCopy('加入提醒事项')}
      </Button>
      {preview && (
        <MeetingTodoPreview
          point={point}
          create={reminders.create}
          added={() => setAdded(true)}
          close={() => setPreview(false)}
        />
      )}
    </div>
  );
}

function MeetingTodoPreview({
  point,
  create,
  added,
  close
}: {
  point: MeetingDigest['actions'][number];
  create: SystemReminders['create'];
  added: () => void;
  close: () => void;
}) {
  const [title, setTitle] = useState(() =>
    point.text
      .trim()
      .slice(0, 500)
      .replace(/[\uD800-\uDBFF]$/, '')
  );
  const [notes, setNotes] = useState('');
  const [date, setDate] = useState('');
  const [validDate, setValidDate] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const ready = !!title.trim() && validDate;
  async function save() {
    if (!ready || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await create({
        title: title.trim(),
        ...(notes.trim() && { notes: notes.trim() }),
        ...(date && { dueOn: date })
      });
      added();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : interfaceCopy('创建失败，请重试。'));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={interfaceCopy('加入提醒事项')}
      overlaySize="form"
      mask={{ closable: false }}
      onCancel={() => !busy && close()}
      onOk={() => void save()}
      confirmLoading={busy}
      okText={interfaceCopy('确认加入')}
      okButtonProps={{ disabled: !ready || busy }}
      cancelButtonProps={{ disabled: busy }}
    >
      <div className="meeting-todo-preview">
        <section>
          <strong>
            {interfaceCopy('会议行动项 · 转写 {{sources}}', { sources: point.sources.join('、') })}
          </strong>
          <p>{point.text}</p>
          <div>
            <span>
              {interfaceCopy('负责人')} · {point.owner || interfaceCopy('待确认')}
            </span>
            <span>
              {interfaceCopy('会议期限')} · {point.due || interfaceCopy('待确认')}
            </span>
          </div>
        </section>
        <label>
          {interfaceCopy('提醒名称')}
          <Input
            autoFocus
            required
            maxLength={500}
            value={title}
            disabled={busy}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label>
          {interfaceCopy('我的截止日期（可选）')}
          <DateTimePicker
            aria-label={interfaceCopy('我的截止日期（可选）')}
            dateOnly
            value={date}
            onValidityChange={setValidDate}
            onChange={setDate}
            disabled={busy}
          />
        </label>
        <label>
          {interfaceCopy('备注（可选）')}
          <Input.TextArea
            rows={2}
            maxLength={500}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={busy}
          />
        </label>
        <p>
          {interfaceCopy(
            '会议记录的负责人和期限仅供参考。确认后存入这台电脑的“提醒事项”，不会通知或指派其他人。'
          )}
        </p>
        {error && (
          <StatusNotice as="div" tone="error" role="alert">
            {error}
          </StatusNotice>
        )}
      </div>
    </Modal>
  );
}
