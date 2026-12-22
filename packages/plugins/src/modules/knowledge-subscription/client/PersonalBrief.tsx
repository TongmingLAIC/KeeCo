import type { PluginDeliveryDocument } from '@keeco/contracts';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { BriefGlyph as Glyph } from './BriefGlyph';

export function PersonalBrief({ brief }: { brief: PluginDeliveryDocument }) {
  const sources = new Map(brief.sources.map((source) => [source.id, source]));
  return (
    <section>
      <div className="knowledge-line">
        <h3>{copy('本期内容')}</h3>
        {!!sources.size && <small>{copy('点击标题查看原文')}</small>}
      </div>
      <ol className="knowledge-articles">
        {brief.items.map((item, index) => {
          const links = item.sources.flatMap((id) => sources.get(id) ?? []);
          return (
            <li key={index}>
              {links[0] ? (
                <a href={links[0].url} target="_blank" rel="noopener noreferrer">
                  {item.headline} <Glyph name="external" />
                </a>
              ) : (
                <strong>{item.headline}</strong>
              )}
              <p>{item.deck || item.body}</p>
              <div className="knowledge-inline">
                {links.map((source) => (
                  <a
                    key={source.id}
                    className="brief-source"
                    href={source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <Glyph name="link" />
                    {source.publisher || new URL(source.url).hostname}
                    {(source.title || item.tag) && (
                      <span>
                        {'·　'}
                        {source.title || item.tag}
                      </span>
                    )}
                  </a>
                ))}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
