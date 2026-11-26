import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { FileTypeIcon } from './FileTypeIcon';
import type { ExplorerDirectory, ExplorerEntry } from './FileNavigator';

interface TreeNode<T> {
  entry: T;
  parent: T | null;
}

export function fileTreePath<T extends ExplorerEntry>(
  nodes: Map<string, TreeNode<T>>,
  entry?: T
): T[] {
  const path: T[] = [];
  for (let node = entry; node; node = nodes.get(node.key)?.parent ?? undefined) path.unshift(node);
  return path;
}

interface Match<T> {
  entry: T;
  parents: T[];
  path: string;
}
type SearchStatus = 'scanning' | 'partial' | 'unreadable' | 'done';

export function FileTreeFind<T extends ExplorerEntry>({
  nodes,
  focusRequest,
  list,
  locate
}: {
  nodes: Map<string, TreeNode<T>>;
  focusRequest: number;
  list: (parent: T | null, signal: AbortSignal, cursor?: string) => Promise<ExplorerDirectory<T>>;
  locate: (entry: T, parents: T[]) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [index, setIndex] = useState(0);
  const [budget, setBudget] = useState(128);
  const [scan, setScan] = useState<{ term: string; matches: Match<T>[]; status: SearchStatus }>();
  const term = query.trim().toLocaleLowerCase();
  const open = focused && !!term;
  useEffect(() => {
    if (focusRequest) input.current?.focus();
  }, [focusRequest]);
  const cached = useMemo(() => {
    if (!term) return [];
    const found: Match<T>[] = [];
    for (const { entry } of nodes.values()) {
      const chain = fileTreePath(nodes, entry);
      const path = chain.map((item) => item.name).join('/');
      if (path.toLocaleLowerCase().includes(term))
        found.push({ entry, parents: chain.slice(0, -1), path });
    }
    return found;
  }, [nodes, term]);
  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    const timer = window.setTimeout(async () => {
      const queue: Array<{ parents: T[]; after?: string }> = [{ parents: [] }];
      const seen = new Set<string>();
      const matches: Match<T>[] = [];
      let errors = false;
      let cursor = 0;
      while (
        cursor < queue.length &&
        cursor < budget &&
        !ctl.signal.aborted &&
        matches.length < 51
      ) {
        const batch = queue.slice(cursor, Math.min(cursor + 4, budget));
        cursor += batch.length;
        const listings = await Promise.allSettled(
          batch.map(({ parents, after }) => list(parents.at(-1) ?? null, ctl.signal, after))
        );
        if (ctl.signal.aborted) return;
        listings.forEach((result, i) => {
          if (result.status === 'rejected') {
            errors = true;
            return;
          }
          const { parents, after } = batch[i];
          if (result.value.nextCursor && result.value.nextCursor !== after)
            queue.push({ parents, after: result.value.nextCursor });
          for (const entry of result.value.entries) {
            if (seen.has(entry.key)) continue;
            seen.add(entry.key);
            const chain = [...parents, entry];
            const path = chain.map((item) => item.name).join('/');
            if (path.toLocaleLowerCase().includes(term)) matches.push({ entry, parents, path });
            if (entry.folder) queue.push({ parents: chain });
          }
        });
        const status =
          cursor < queue.length
            ? cursor >= budget
              ? 'partial'
              : 'scanning'
            : errors
              ? 'unreadable'
              : 'done';
        setScan({ term, matches: [...matches], status: matches.length >= 51 ? 'done' : status });
      }
    }, 250);
    return () => {
      ctl.abort();
      window.clearTimeout(timer);
    };
  }, [open, term, list, budget]);
  const result = scan?.term === term ? scan : undefined;
  const matches = [
    ...new Map([...cached, ...(result?.matches ?? [])].map((m) => [m.entry.key, m])).values()
  ].sort(
    (a, b) =>
      Number(b.entry.name.toLocaleLowerCase().startsWith(term)) -
        Number(a.entry.name.toLocaleLowerCase().startsWith(term)) || a.path.localeCompare(b.path)
  );
  const shown = matches.slice(0, 50);
  const active = Math.min(index, shown.length - 1);
  function pick(match: Match<T>) {
    setQuery('');
    locate(match.entry, match.parents);
  }
  return (
    <div className="file-tree-find">
      <label>
        <Search size={14} aria-hidden />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label={interfaceCopy('搜索文件和文件夹')}
          placeholder={interfaceCopy('搜索文件和文件夹')}
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-activedescendant={open && active >= 0 ? id + active : undefined}
          value={query}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => {
            setQuery(event.target.value);
            setIndex(0);
            setBudget(128);
            setScan(undefined);
          }}
          onKeyDown={(event) => {
            if (!open || event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            } else if (event.key === 'Enter' && shown[active]) {
              event.preventDefault();
              pick(shown[active]);
            } else if (['ArrowDown', 'ArrowUp'].includes(event.key) && shown.length) {
              event.preventDefault();
              const next =
                (active + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length;
              setIndex(next);
              document.getElementById(id + next)?.scrollIntoView?.({ block: 'nearest' });
            }
          }}
        />
      </label>
      {open && (
        <div className="file-tree-find-popup">
          <ul role="listbox" aria-label={interfaceCopy('查找结果')} id={id}>
            {shown.map(({ entry, path, parents }, i) => (
              <li
                key={entry.key}
                role="option"
                id={id + i}
                aria-selected={i === active}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick({ entry, path, parents })}
              >
                <FileTypeIcon name={entry.name} folder={entry.folder} mediaType={entry.mediaType} />
                <div>
                  <strong>{entry.name}</strong>
                  <small title={path}>/ {path}</small>
                </div>
              </li>
            ))}
          </ul>
          {(!result || result.status === 'scanning') && (
            <p role="status">{interfaceCopy('正在搜索子目录…')}</p>
          )}
          {result?.status === 'done' && !shown.length && (
            <p role="status">{interfaceCopy('没有匹配的文件或文件夹')}</p>
          )}
          {result?.status === 'unreadable' && (
            <p role="status">{interfaceCopy('部分目录无法读取')}</p>
          )}
          {result?.status === 'partial' && (
            <button
              type="button"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => setBudget((n) => n * 2)}
            >
              {interfaceCopy('继续搜索更多目录')}
            </button>
          )}
          {matches.length > shown.length && (
            <p role="status">{interfaceCopy('显示前 50 项，可继续输入以缩小范围')}</p>
          )}
        </div>
      )}
    </div>
  );
}
