import { useId, useState } from 'react';
import { ViewTabs } from '@keeco/components/basic/ViewTabs';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { TemplatePageControls } from './TemplatePageViewer';

export function TemplateDocumentExcerpt({
  format,
  rows,
  printPages
}: {
  format: 'docx' | 'xlsx';
  rows: string[][];
  printPages: string[];
}) {
  const id = useId();
  const [view, setView] = useState<'print' | 'text'>('print');
  const [page, setPage] = useState(0);
  const pageUrl = printPages[page];
  if (!rows.length && !pageUrl) return null;
  const label = interfaceCopy(format === 'docx' ? '正文节选' : '工作表节选');
  const excerpt =
    format === 'docx' ? (
      <div className="template-excerpt-mat">
        <article className="template-excerpt-paper">
          {rows.map(([style, text], i) => (
            <p key={i} data-style={style?.toLowerCase()}>
              {text}
            </p>
          ))}
        </article>
      </div>
    ) : (
      <div className="template-excerpt-sheet" role="region" aria-label={label} tabIndex={0}>
        <table aria-label={label}>
          <thead>
            <tr>
              <td />
              {rows[0]?.map((_, i) => (
                <th key={i} scope="col">
                  {String.fromCharCode(65 + i)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i}>
                <th scope="row">{i + 1}</th>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  const pageLabel = interfaceCopy('第 {{v0}} 页', { v0: page + 1 });
  const printLabel = printPages.length > 1 ? interfaceCopy('页面预览') : pageLabel;
  const paper = pageUrl && (
    <>
      {printPages.length > 1 && (
        <TemplatePageControls
          index={page}
          count={printPages.length}
          label={pageLabel + ' / ' + interfaceCopy('共 {{v0}} 页', { v0: printPages.length })}
          onChange={setPage}
        />
      )}
      <div className="template-excerpt-mat template-print-mat">
        <img src={pageUrl} alt={pageLabel} />
      </div>
    </>
  );
  return (
    <section className="template-excerpt">
      {paper && rows.length > 0 ? (
        <>
          <ViewTabs
            id={id}
            label={interfaceCopy('页面预览')}
            panelId={id + '-panel'}
            value={view}
            onChange={setView}
            items={[
              { key: 'print', label: printLabel },
              { key: 'text', label }
            ]}
          />
          <div role="tabpanel" id={id + '-panel'} aria-labelledby={id + '-' + view + '-tab'}>
            {view === 'print' ? paper : excerpt}
          </div>
        </>
      ) : (
        <>
          <h2>{paper ? printLabel : label}</h2>
          {paper || excerpt}
        </>
      )}
    </section>
  );
}
