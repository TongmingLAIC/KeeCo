import type { CSSProperties } from 'react';
import { Button, ListItemButton } from '@keeco/components/basic';
import { PluginDetailSectionHeading } from '@keeco/components/advanced/market/PluginDetailLayout';
import { Plus } from 'lucide-react';
import { PromptChoice } from '@keeco/components/basic/PromptChoice';
import type { bundledCatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import arrow from './preview-arrow.svg';
import './PluginPreview.css';

type Display = NonNullable<ReturnType<typeof bundledCatalogDisplay>>;

export function PluginPreview({
  preview,
  showSummary,
  expandedGuide,
  entries,
  examples,
  onTry,
  onOpen
}: {
  preview: NonNullable<Display['preview']>;
  showSummary: boolean;
  expandedGuide: boolean;
  entries: Display['examples'];
  examples: string[];
  onTry: ((prompt: string) => void) | undefined;
  onOpen: ((create?: boolean) => void) | undefined;
}) {
  const steps = (
    <span className="plugin-preview-steps">
      {preview.steps.map((step, index) => (
        <span key={step.title}>
          {index > 0 && <img src={arrow} alt="" />}
          <span
            className="plugin-preview-step"
            style={{ '--step-fill': step.fill } as CSSProperties}
          >
            <span>{copy(step.caption)}</span>
            <strong>{copy(step.title)}</strong>
            <span>{copy(step.body)}</span>
            <span>{step.footer}</span>
          </span>
        </span>
      ))}
    </span>
  );
  return (
    <section className="plugin-preview" aria-label={copy(preview.title)}>
      {showSummary && <p>{copy(preview.summary)}</p>}
      {onOpen && preview.createLabel && (
        <PluginDetailSectionHeading
          title={copy(preview.title)}
          actions={
            <Button
              type="link"
              inline
              icon={<Plus size={16} aria-hidden />}
              onClick={() => onOpen(true)}
            >
              {copy(preview.createLabel)}
            </Button>
          }
        />
      )}
      {onOpen ? (
        <ListItemButton variant="row" aria-label={copy(preview.title)} onClick={() => onOpen()}>
          {steps}
        </ListItemButton>
      ) : (
        steps
      )}
      {examples.length > 0 && <h2>{copy(expandedGuide ? '更多使用示例' : '使用示例')}</h2>}
      {examples.map((prompt, index) => {
        const entry = entries?.[index];
        const title =
          entry && typeof entry !== 'string' && copy(entry.prompt) === prompt
            ? entry.title
            : undefined;
        return (
          <PromptChoice
            key={prompt}
            label={copy('在会话中使用：{{v0}}', { v0: prompt })}
            {...(onTry ? { onChoose: () => onTry(prompt) } : {})}
          >
            <span>
              {title && <strong>{copy(title)}</strong>}
              {prompt}
            </span>
          </PromptChoice>
        );
      })}
    </section>
  );
}
