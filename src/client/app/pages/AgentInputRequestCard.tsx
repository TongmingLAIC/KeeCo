import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { PrimaryActionButton } from '@keeco/components/basic';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { TextInput, MultilineInput } from '@keeco/components/basic/TextFields';
import { useId, useState } from 'react';
import { Check, ChevronRight, LoaderCircle } from 'lucide-react';
import type { CollaborationRunInputRequestView } from '@keeco/shared/api';
import { sessionMessages, MessageContent } from '../plugins/sessionMessages';
import './AgentInputRequestCard.css';

export function AgentInputRequestCard({
  request,
  value,
  pending,
  error,
  step,
  total,
  onChange,
  onSubmit,
  onSubmitAnswer,
  onSubmitResult
}: {
  request: CollaborationRunInputRequestView;
  value: string;
  pending: boolean;
  error?: string;
  step?: number;
  total?: number;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onSubmitAnswer?: (answer: string) => void;
  onSubmitResult?: (answer: string, result: import('@keeco/shared/api').HumanInputResult) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const optionGroupId = useId();
  const [note, setNote] = useState({ interactionId: request.interactionId, value: '' });
  const lastNote = note.interactionId === request.interactionId ? note.value : '';
  const noteId = useId();
  const multiple = request.selectionMode === 'multiple';
  const selected = multiple
    ? new Set(
        value
          .split('、')
          .map((item) => item.trim())
          .filter(Boolean)
      )
    : new Set(value ? [value] : []);
  const lastOption = request.options[request.options.length - 1];
  const lastSelected = Boolean(lastOption && selected.has(lastOption));
  const showProgress = Boolean(step && total && total > 1);
  if (!sessionMessages)
    return (
      <StatusNotice tone="warning" role="alert">
        {interfaceCopy('当前入口不可用。')}
      </StatusNotice>
    );
  const structuredHumanHelp = sessionMessages.messageContainsAskHumanHelp(request.prompt);

  function toggleOption(option: string) {
    if (!multiple) {
      onChange(option);
      return;
    }
    const next = new Set(selected);
    if (next.has(option)) next.delete(option);
    else next.add(option);
    onChange(request.options.filter((item) => next.has(item)).join('、'));
  }

  function composeAnswer() {
    const note = lastNote.trim();
    if (!note) return value;
    if (lastOption && lastSelected && multiple) {
      return request.options
        .filter((item) => selected.has(item))
        .map((item) => (item === lastOption ? `${item}：${note}` : item))
        .join('、');
    }
    if (lastOption && lastSelected) return `${lastOption}：${note}`;
    return value ? `${value}；补充说明：${note}` : note;
  }

  function handleSubmit() {
    const answer = composeAnswer();
    if (onSubmitAnswer) onSubmitAnswer(answer);
    else onSubmit();
  }

  return (
    <section
      className="agent-input-request-card"
      aria-label={interfaceCopy('需要补充信息')}
      aria-busy={pending}
    >
      {!structuredHumanHelp ? (
        <header>
          <h3>
            {request.prompt}
            {request.options.length ? (
              <span>{multiple ? interfaceCopy('多选') : interfaceCopy('单选')}</span>
            ) : null}
          </h3>
        </header>
      ) : null}
      {showProgress ? (
        <div
          className="agent-input-request-progress"
          aria-label={interfaceCopy('第 {{v0}} 步，共 {{v1}} 步', { v0: step, v1: total })}
        >
          {Array.from({ length: total! }, (_, index) => (
            <span
              key={index}
              className={index + 1 < step! ? 'is-complete' : index + 1 === step ? 'is-current' : ''}
            >
              {index + 1 < step! ? <Check size={11} aria-hidden /> : null}
            </span>
          ))}
        </div>
      ) : null}
      {request.description ? (
        <p className="agent-input-request-description">{request.description}</p>
      ) : null}
      {structuredHumanHelp ? (
        <fieldset className="agent-input-request-structured-help" disabled={pending}>
          <MessageContent
            content={request.prompt}
            keepHumanHelpUntilResolved
            onHumanHelpSubmit={(answer) => onSubmitAnswer?.(answer)}
            onHumanHelpResult={onSubmitResult}
          />
        </fieldset>
      ) : request.options.length ? (
        <div
          className="agent-input-request-options"
          role={multiple ? 'group' : 'radiogroup'}
          aria-label={interfaceCopy('可选回复')}
        >
          {request.options.map((option) => {
            const isSelected = selected.has(option);
            return (
              <div className="agent-input-request-option-block" key={option}>
                <ChoiceInput
                  presentation="card"
                  className={isSelected ? 'is-selected' : undefined}
                  type={multiple ? 'checkbox' : 'radio'}
                  name={multiple ? undefined : optionGroupId}
                  checked={isSelected}
                  disabled={pending}
                  onChange={() => toggleOption(option)}
                >
                  <span>{option}</span>
                </ChoiceInput>
              </div>
            );
          })}
          <label htmlFor={noteId}>{interfaceCopy('补充说明（选填）')}</label>
          <TextInput
            id={noteId}
            className="agent-input-request-option-note"
            aria-label={interfaceCopy('补充说明')}
            value={lastNote}
            placeholder={interfaceCopy('输入补充说明')}
            disabled={pending}
            onChange={(event) =>
              setNote({ interactionId: request.interactionId, value: event.target.value })
            }
          />
        </div>
      ) : (
        <MultilineInput
          value={value}
          aria-label={interfaceCopy('{{v0}}收集的信息', { v0: request.agentName })}
          maxLength={8192}
          placeholder={interfaceCopy('输入你的补充信息…')}
          disabled={pending}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {error ? (
        <StatusNotice as="p" tone="error" className="agent-input-request-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      {structuredHumanHelp && pending ? (
        <p className="agent-input-request-description" role="status">
          <LoaderCircle className="agent-home-spin" size={14} aria-hidden />
          {interfaceCopy(' 正在提交信息…')}
        </p>
      ) : null}
      {!structuredHumanHelp ? (
        <footer>
          <PrimaryActionButton
            className="agent-input-request-submit"

            htmlType="button"
            disabled={pending || !value.trim()}
            onClick={handleSubmit}
          >
            {pending ? <LoaderCircle className="agent-home-spin" size={16} aria-hidden /> : null}
            {pending
              ? interfaceCopy('正在提交…')
              : showProgress && step! < total!
                ? interfaceCopy('下一步')
                : interfaceCopy('确认继续')}
            <ChevronRight size={14} aria-hidden />
          </PrimaryActionButton>
        </footer>
      ) : null}
    </section>
  );
}
