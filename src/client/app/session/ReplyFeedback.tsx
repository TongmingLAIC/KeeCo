import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useSessionApi } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { MessageActionButton } from '@keeco/components/advanced/MessageActionButton';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useRef, useState } from 'react';
import { App, Button, Input, Modal } from '@keeco/components/basic';
import { Info, ThumbsDown, ThumbsUp } from 'lucide-react';
import {
  replyFeedbackReasons,
  type ReplyFeedbackInput,
  type ReplyFeedbackView
} from '@keeco/contracts';

import './ReplyFeedback.css';
import { productMeasurements } from '../../shared/telemetry/product';

/** Mounted with the durable reply identity as its key; previews cannot be rated. */
export default function ReplyFeedback({
  sessionId,
  itemId,
  completedRunId
}: {
  sessionId: string;
  itemId: string;
  completedRunId?: string;
}) {
  const { message } = App.useApp();
  const { getReplyFeedback, saveReplyFeedback } = useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [saved, setSaved] = useState<ReplyFeedbackView | null>(null);
  const [rating, setRating] = useState<ReplyFeedbackInput['rating']>();
  const [reasons, setReasons] = useState<string[]>([]);
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const lock = useRef(false);
  const loadSequence = useRef(0);
  const load = async (selected: ReplyFeedbackInput['rating']) => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    setError('');
    try {
      const { feedback } = await getReplyFeedback(sessionId, itemId);
      if (sequence !== loadSequence.current) return;
      setSaved(feedback);
      setReasons(feedback?.rating === selected ? feedback.reasons : []);
      setDetails(feedback?.rating === selected ? feedback.details : '');
    } catch {
      if (sequence === loadSequence.current) setError('反馈读取失败，请重试。');
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  };
  const open = (selected: ReplyFeedbackInput['rating']) => {
    setRating(selected);
    setReasons([]);
    setDetails('');
    setNotice('');
    void load(selected);
  };
  const close = () => {
    if (lock.current) return;
    loadSequence.current += 1;
    setRating(undefined);
  };
  const submit = async () => {
    if (!rating || lock.current || loading || (!reasons.length && !details.trim())) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const { feedback } = await saveReplyFeedback(sessionId, itemId, {
        rating,
        reasons,
        details: details.trim()
      });
      setSaved(feedback);
      setRating(undefined);
      if (feedback.rating === 'down' && completedRunId)
        productMeasurements.taskProblemReported(completedRunId);
      const confirmation = '反馈已提交，感谢你的反馈。';
      if (message?.success) void message.success(interfaceCopy(confirmation));
      else setNotice(confirmation);
    } catch {
      setError('提交未确认，请重试。你的反馈内容已保留。');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <MessageActionButton
        htmlType="button"
        className="sess-feedback-action"
        aria-label={interfaceCopy('点赞')}
        title={interfaceCopy('点赞')}
        aria-pressed={saved?.rating === 'up'}
        onClick={() => open('up')}
      >
        <ThumbsUp size={15} aria-hidden />
      </MessageActionButton>
      <MessageActionButton
        htmlType="button"
        className="sess-feedback-action"
        aria-label={interfaceCopy('点踩')}
        title={interfaceCopy('点踩')}
        aria-pressed={saved?.rating === 'down'}
        onClick={() => open('down')}
      >
        <ThumbsDown size={15} aria-hidden />
      </MessageActionButton>
      {notice ? (
        <span className="sess-sr-only" role="status">
          {interfaceCopy(notice)}
        </span>
      ) : null}
      <Modal
        open={!!rating}
        title={rating === 'up' ? interfaceCopy('回复优秀') : interfaceCopy('回复不佳')}
        onCancel={close}
        footer={null}
        overlaySize="prompt"
        className="sess-feedback-modal"
        centered
        closable={!busy}
        keyboard={!busy}
        mask={{ closable: !busy }}
      >
        {loading ? <ContentState busy title={interfaceCopy('正在读取反馈…')} /> : null}
        <div
          className="sess-feedback-reasons"
          role="group"
          aria-label={interfaceCopy('反馈原因（可多选）')}
        >
          {(rating ? replyFeedbackReasons[rating] : []).map((reason) => {
            const selected = reasons.includes(reason);
            return (
              <div className="sess-feedback-option keeco-action-list" key={reason}>
                <ControlButton
                  htmlType="button"
                  type="text"
                  inline
                  block
                  aria-pressed={selected}
                  disabled={busy || loading}
                  onClick={() =>
                    setReasons((current) =>
                      selected ? current.filter((value) => value !== reason) : [...current, reason]
                    )
                  }
                >
                  {reason}
                  <span className="sess-feedback-switch" aria-hidden />
                </ControlButton>
              </div>
            );
          })}
        </div>
        <label className="sess-feedback-details">
          {interfaceCopy('反馈详情（选填）')}
          <Input.TextArea
            aria-label={interfaceCopy('反馈详情（选填）')}
            placeholder={interfaceCopy('填写详情（选填）')}
            value={details}
            onChange={(event) => setDetails(event.target.value)}
            maxLength={4000}
            rows={3}
            disabled={busy || loading}
          />
        </label>
        <p className="sess-feedback-hint">
          <Info size={16} aria-hidden />
          {interfaceCopy('你的反馈将用于改进 KeeCo 的回复体验。')}
        </p>
        {error ? (
          <StatusNotice as="p" tone="error" className="sess-feedback-error" role="alert">
            {error}
            {error.startsWith('反馈读取') ? (
              <Button type="link" onClick={() => rating && void load(rating)}>
                {interfaceCopy('重新读取')}
              </Button>
            ) : null}
          </StatusNotice>
        ) : null}
        <div className="sess-feedback-actions">
          <Button variant="outlined" onClick={close} disabled={busy}>
            {interfaceCopy('取消')}
          </Button>
          <Button
            type="primary"
            aria-label={interfaceCopy('提交')}
            color="primary"
            loading={busy}
            disabled={
              loading || error.startsWith('反馈读取') || (!reasons.length && !details.trim())
            }
            onClick={() => void submit()}
          >
            {interfaceCopy('提交反馈')}
          </Button>
        </div>
      </Modal>
    </>
  );
}
