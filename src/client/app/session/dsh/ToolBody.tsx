/** DSH ToolRow's input/output sections and ToolDetails' structured item list.
 * The Session host supplies the authorized input and result renderers. */
import type { ReactNode } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import css from '@keeco/components/advanced/conversation/dsh/ToolRow.module.css';
import detail from '@keeco/components/advanced/conversation/dsh/ToolDetails.module.css';

export function ToolBody({
  structured,
  input,
  source,
  children
}: {
  structured: boolean;
  input: ReactNode;
  source?: string | undefined;
  children: ReactNode;
}) {
  const inputLabel = interfaceCopy('输入');
  const outputLabel = interfaceCopy('执行输出');
  const sourceLabel = interfaceCopy('工具来源');
  const attribution = source && (
    <dl className={detail.fields} aria-label={sourceLabel}>
      <div className={detail.field}>
        <dt>{sourceLabel}</dt>
        <dd>{source}</dd>
      </div>
    </dl>
  );
  if (structured)
    return (
      <div className={detail.root}>
        <ul className={detail.list}>
          {input != null && (
            <li className={detail.item}>
              <section aria-label={inputLabel}>{input}</section>
            </li>
          )}
          <li className={detail.item}>
            <section aria-label={outputLabel}>{children}</section>
          </li>
          {attribution && <li className={detail.item}>{attribution}</li>}
        </ul>
      </div>
    );
  return (
    <div className={css.ioCard}>
      {input != null && (
        <>
          <section className={css.ioSection} aria-label={inputLabel}>
            <span className={css.ioLabel} aria-hidden>
              {inputLabel}
            </span>
            <div className={css.ioText}>{input}</div>
          </section>
          <span className={css.ioDivider} aria-hidden />
        </>
      )}
      <section className={css.ioSection} aria-label={outputLabel} tabIndex={0}>
        <span className={css.ioLabel} aria-hidden>
          {interfaceCopy('输出')}
        </span>
        <div className={css.ioText}>{children}</div>
      </section>
      {attribution && (
        <>
          <span className={css.ioDivider} aria-hidden />
          <div className={css.ioSource}>{attribution}</div>
        </>
      )}
    </div>
  );
}
