import { MatchText } from './LibraryMatchText';
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Button, ContentState, Drawer, ListItemButton, Select } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { libraryMemoryPageSize, type LibraryContent } from '../library-content';

type Memories = Extract<LibraryContent, { view: 'memories' }>;
type Hit = Memories['results'][number];

const kinds: Record<string, string> = {
  fact: '事实',
  decision: '决策',
  preference: '偏好',
  summary: '摘要',
  workflow: '流程',
  experience: '经验',
  skill: '技能'
};
const layers: Record<string, string> = { team: '团队共享', member: '个人' };
const label = (value: string, vocabulary: Record<string, string>, fallback: string) =>
  Object.hasOwn(vocabulary, value) ? copy(vocabulary[value]) : copy(fallback);

function date(value?: string) {
  if (!value) return '';
  const time = new Date(value);
  return Number.isNaN(time.getTime())
    ? ''
    : time.toLocaleString(interfaceLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

export function MemoryLibraryMemories({
  data,
  query,
  offset,
  onPage,
  fromMemory
}: {
  data: Memories;
  query: string;
  offset: number;
  onPage(offset: number): void;
  fromMemory?: ((hit: Hit) => void) | undefined;
}) {
  const [kind, setKind] = useState('');
  const [layer, setLayer] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const selected = data.results.find((row) => row.id === selectedId);
  const rows = data.results.filter(
    (row) => (!kind || row.kind === kind) && (!layer || row.layer === layer)
  );
  const options = (key: 'kind' | 'layer', names: Record<string, string>, fallback: string) =>
    Array.from(
      new Set(data.results.map((row) => row[key]).filter((value): value is string => !!value)),
      (value) => ({ value, label: label(value, names, fallback) })
    );
  const kindOptions = options('kind', kinds, '其他类型');
  const layerOptions = options('layer', layers, '其他归属');
  const paged =
    !query && data.total !== undefined && (offset > 0 || data.total > data.results.length);
  return (
    <section className="library-memory-results">
      <header className="library-memory-filters">
        <h2>{copy(query ? '召回结果' : '最近写入')}</h2>
        {data.results.length > 0 && (
          <span>{copy('{{count}} 条记忆', { count: data.total ?? data.results.length })}</span>
        )}
        {(kindOptions.length > 1 || layerOptions.length > 1) && (
          <div>
            {paged && <small>{copy('筛选当前页')}</small>}
            {kindOptions.length > 1 && (
              <Select
                aria-label={copy('记忆类型')}
                value={kind}
                onChange={setKind}
                options={[{ value: '', label: copy('全部类型') }, ...kindOptions]}
              />
            )}
            {layerOptions.length > 1 && (
              <Select
                aria-label={copy('记忆归属')}
                value={layer}
                onChange={setLayer}
                options={[{ value: '', label: copy('全部归属') }, ...layerOptions]}
              />
            )}
          </div>
        )}
      </header>
      {rows.length ? (
        <ul className="library-memory-list">
          {rows.map((hit) => (
            <li key={hit.id}>
              <ListItemButton
                variant="navigation"
                className="library-memory-row"
                onClick={() => setSelectedId(hit.id)}
              >
                <span className="library-reading-meta">
                  {hit.kind && (
                    <span className="library-kind" data-kind={hit.kind}>
                      {label(hit.kind, kinds, '其他类型')}
                    </span>
                  )}
                  {hit.layer && <span>{label(hit.layer, layers, '其他归属')}</span>}
                  {hit.person && <span>{hit.person}</span>}
                  {date(hit.createdAt) && (
                    <time dateTime={hit.createdAt}>{date(hit.createdAt)}</time>
                  )}
                </span>
                <span className="library-memory-excerpt">
                  <MatchText text={hit.content} query={query} />
                </span>
                <ChevronRight size={16} aria-hidden />
              </ListItemButton>
            </li>
          ))}
        </ul>
      ) : (
        <ContentState title={copy(query || kind || layer ? '没有找到匹配的记忆' : '暂无记忆')} />
      )}
      {paged && (
        <nav className="library-memory-pages" aria-label={copy('记忆分页')}>
          <Button
            disabled={!offset}
            onClick={() => onPage(Math.max(0, offset - libraryMemoryPageSize))}
          >
            {copy('上一页')}
          </Button>
          <span>
            {copy('第 {{page}} 页', { page: Math.floor(offset / libraryMemoryPageSize) + 1 })}
          </span>
          <Button
            disabled={!data.results.length || offset + data.results.length >= data.total!}
            onClick={() => onPage(offset + data.results.length)}
          >
            {copy('下一页')}
          </Button>
        </nav>
      )}
      <Drawer title={copy('记忆详情')} open={!!selected} onClose={() => setSelectedId('')}>
        {selected && (
          <div className="library-memory-detail">
            <p>
              <MatchText text={selected.content} query={query} />
            </p>
            <dl>
              {[
                [copy('记忆类型'), label(selected.kind, kinds, '其他类型')],
                [copy('记忆归属'), selected.layer && label(selected.layer, layers, '其他归属')],
                [copy('成员'), selected.person],
                [copy('来源智能体'), selected.agent],
                [copy('写入时间'), date(selected.createdAt)],
                [copy('发生时间'), date(selected.occurredAt)],
                [copy('召回次数'), selected.recallCount],
                [copy('最近召回'), date(selected.lastRecalledAt)]
              ].map(
                ([name, value]) =>
                  value !== undefined &&
                  value !== '' && (
                    <div key={name}>
                      <dt>{name}</dt>
                      <dd>{value}</dd>
                    </div>
                  )
              )}
            </dl>
            {selected.kind === 'workflow' && fromMemory && (
              <Button onClick={() => fromMemory(selected)}>{copy('整理为经验')}</Button>
            )}
          </div>
        )}
      </Drawer>
    </section>
  );
}
