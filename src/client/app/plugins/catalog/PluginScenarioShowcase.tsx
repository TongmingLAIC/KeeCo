import { ArrowUpRight, MessageSquareText } from 'lucide-react';
import { IconButton } from '@keeco/components/basic';
import { PromptChoice } from '@keeco/components/basic/PromptChoice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { usePluginProductDisplay } from './productPresentation';
import { catalogCommand } from './catalogCommands';
import './PluginScenarioShowcase.css';

export function PluginScenarioShowcase({
  product,
  examples,
  onTry
}: {
  product?: ReturnType<typeof usePluginProductDisplay>;
  examples: string[];
  onTry?: (prompt: string) => void;
}) {
  if (!examples.length) return null;
  const commandIdentity = catalogCommand(product);
  if (!commandIdentity)
    return (
      <ul className="plugin-prompt-list" aria-label={interfaceCopy('使用示例')}>
        {examples.map((prompt) => (
          <li key={prompt}>
            <MessageSquareText size={17} aria-hidden />
            <span>{prompt}</span>
            {onTry && (
              <IconButton
                label={interfaceCopy('在会话中使用：{{v0}}', { v0: prompt })}
                icon={<ArrowUpRight size={17} />}
                variant="outlined"
                onClick={() => onTry(prompt)}
              />
            )}
          </li>
        ))}
      </ul>
    );
  return (
    <section className="catalog-command-examples" aria-label={interfaceCopy('使用示例')}>
      <h2>{interfaceCopy('使用示例')}</h2>
      <div className="plugin-scenario-examples">
        {examples.map((prompt) => (
          <PromptChoice
            key={prompt}
            label={interfaceCopy('在会话中使用：{{v0}}', { v0: prompt })}
            {...(onTry ? { onChoose: () => onTry(prompt) } : {})}
          >
            <span className="plugin-scenario-text">{prompt}</span>
          </PromptChoice>
        ))}
      </div>
    </section>
  );
}
