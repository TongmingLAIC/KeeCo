import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as TextButton, Popover } from '@keeco/components/basic';
import { TextInput } from '@keeco/components/basic/TextFields';
import { ChoiceInput } from '@keeco/components/basic/SpecialFields';
import { Replace, ReplaceAll, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { OfficeSlide } from '@keeco/shared/api/types/office';
import { countMatches, firstReplaceTarget } from './officePptFind';
import type { OfficeSession } from './useOfficeSession';

type FindScope = 'deck' | 'slide';
const ScopeStorageKey = 'keeco.office.ppt-find-scope';

/** The scope choice is a stable preference: reuse the last scope on the next open. */
function storedScope(): FindScope {
  try {
    return window.localStorage.getItem(ScopeStorageKey) === 'slide' ? 'slide' : 'deck';
  } catch {
    return 'deck';
  }
}

export function OfficePptFindReplace({
  session,
  slide
}: {
  session: OfficeSession;
  slide: OfficeSlide;
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [replacement, setReplacement] = useState('');
  const [scope, setScope] = useState<FindScope>(storedScope);
  const [notice, setNotice] = useState('');
  const [replacingOne, setReplacingOne] = useState(false);
  const inspect = session.document?.result?.inspect;
  const slides = useMemo(() => inspect?.slides ?? [], [inspect?.slides]);
  const locked = Boolean(
    session.busy || session.conflict || session.uncertain || session.awaitingRefresh
  );
  const scopeSlides = useMemo(
    () => (scope === 'slide' ? slides.filter((item) => item.slideId === slide.slideId) : slides),
    [slides, scope, slide.slideId]
  );
  const search = useMemo(() => countMatches(scopeSlides, query), [scopeSlides, query]);
  const firstTarget = useMemo(() => firstReplaceTarget(scopeSlides, query), [scopeSlides, query]);
  const tooLong = [...query].length > 256;
  const disabled = locked || session.dirty || !search.matchCount || search.unsafe || tooLong;
  // replaceText resolves exactly one occurrence in one paragraph, so it is only
  // offered when the first hit is unambiguous and safely editable.
  const singleDisabled =
    disabled || !firstTarget || firstTarget.ambiguous || firstTarget.unsafe || replacingOne;

  const replaceAll = async () => {
    const document = session.document;
    if (!document || disabled) return;
    if (session.dirty) {
      setNotice(interfaceCopy('请先保存当前草稿，再执行整篇替换。'));
      return;
    }
    setNotice(interfaceCopy('正在核对命中并保存…'));
    const saved = await session.run('transact', {
      baseVersion: document.version,
      baseDigest: document.digest,
      commands: [
        {
          type: 'replaceAllText',
          find: query,
          replacement,
          expectedMatches: search.matchCount,
          ...(scope === 'slide' ? { slideId: slide.slideId } : {}),
          // An interactive replace may lengthen text past its box; PowerPoint
          // shows the overflow rather than failing the edit.
          allowOverflow: true
        }
      ]
    });
    setNotice(
      saved
        ? interfaceCopy('已保存替换 {{v0}} 处', { v0: search.matchCount })
        : interfaceCopy('替换未保存，请核对文档状态后重试。')
    );
  };

  const replaceOne = async () => {
    const document = session.document;
    if (!document || singleDisabled || !firstTarget) return;
    setReplacingOne(true);
    setNotice(interfaceCopy('正在替换第一处…'));
    const saved = await session.run('transact', {
      baseVersion: document.version,
      baseDigest: document.digest,
      commands: [
        {
          type: 'replaceText',
          elementId: firstTarget.elementId,
          paragraphId: firstTarget.paragraphId,
          expectedText: query,
          text: replacement,
          // An interactive replace may lengthen text past its box; PowerPoint
          // shows the overflow rather than failing the edit.
          allowOverflow: true
        }
      ]
    });
    setReplacingOne(false);
    setNotice(
      saved ? interfaceCopy('已替换第一处') : interfaceCopy('替换未保存，请核对文档状态后重试。')
    );
  };

  const chooseScope = (next: FindScope) => {
    setScope(next);
    setNotice('');
    try {
      window.localStorage.setItem(ScopeStorageKey, next);
    } catch {
      /* a preference only; storage failures keep the in-memory scope */
    }
  };

  const content = (
    <div className="office-ppt-find" role="search" aria-label={interfaceCopy('查找替换幻灯片文字')}>
      <TextInput
        aria-label={interfaceCopy('查找内容')}
        placeholder={interfaceCopy('查找幻灯片文字')}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setNotice('');
        }}
      />
      <TextInput
        aria-label={interfaceCopy('替换内容')}
        placeholder={interfaceCopy('替换为')}
        value={replacement}
        onChange={(event) => setReplacement(event.target.value)}
      />
      <div className="office-ppt-find-controls">
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          aria-label={interfaceCopy('替换第一处')}
          title={
            !firstTarget
              ? interfaceCopy('没有可替换的命中')
              : firstTarget.ambiguous
                ? interfaceCopy('该段落有多处命中，请使用全部替换')
                : firstTarget.unsafe
                  ? interfaceCopy('第一处命中不可安全替换')
                  : interfaceCopy('只替换第一处命中')
          }
          disabled={singleDisabled}
          onClick={() => void replaceOne()}
        >
          <ReplaceAll size={14} />
          {interfaceCopy('替换一处')}
        </TextButton>
        <TextButton
          autoInsertSpace={false}
          htmlType="button"
          disabled={disabled}
          onClick={() => void replaceAll()}
          type="primary"
        >
          <Replace size={14} />
          {interfaceCopy('全部替换 · ')}
          {search.matchCount}
        </TextButton>
        <div
          className="office-ppt-find-scope"
          role="radiogroup"
          aria-label={interfaceCopy('替换范围')}
        >
          <ChoiceInput
            type="radio"
            name="office-ppt-find-scope"
            checked={scope === 'deck'}
            onChange={() => chooseScope('deck')}
          >
            {interfaceCopy('整份演示文稿')}
          </ChoiceInput>
          <ChoiceInput
            type="radio"
            name="office-ppt-find-scope"
            checked={scope === 'slide'}
            onChange={() => chooseScope('slide')}
          >
            {interfaceCopy('当前页')}
          </ChoiceInput>
        </div>
        {notice ? (
          <StatusNotice as="span" tone="info" className="office-ppt-find-notice" role="status">
            {notice}
          </StatusNotice>
        ) : null}
      </div>
      {tooLong ? (
        <StatusNotice as="span" tone="info" role="status">
          {interfaceCopy('查找内容最多 256 个字符')}
        </StatusNotice>
      ) : null}
      {search.unsafe ? (
        <StatusNotice as="span" tone="info" role="status">
          {interfaceCopy('命中包含不可安全替换的文字，请缩小范围')}
        </StatusNotice>
      ) : null}
      {session.dirty ? (
        <StatusNotice as="span" tone="info" role="status">
          {interfaceCopy('请先保存当前草稿')}
        </StatusNotice>
      ) : null}
    </div>
  );

  return (
    <Popover
      trigger="click"
      placement="bottomLeft"
      open={open}
      onOpenChange={setOpen}
      content={content}
    >
      <TextButton
        type="text"
        aria-label={interfaceCopy('查找替换')}
        title={interfaceCopy('查找和替换')}
        aria-pressed={open}
        onMouseDown={(event) => event.preventDefault()}
      >
        <Search size={14} />
      </TextButton>
    </Popover>
  );
}
