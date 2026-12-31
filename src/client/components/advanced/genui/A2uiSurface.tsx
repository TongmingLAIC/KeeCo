import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import { A2uiSurface as A2uiElement, basicCatalog, type LitComponentApi } from '@a2ui/lit/v0_9';
import { A2uiMessageSchema, MessageProcessor } from '@a2ui/web_core/v0_9';
import { sessionA2uiCatalog } from './A2uiChart';
import userPromptStyles from './user-prompt.css?inline';
import controlsStyles from './a2ui-controls.css?inline';

/** Render the submitted protocol stream with the upstream renderer, not a
 * parallel implementation. A component event can only use a server-admitted action. */
export default function A2uiSurface({
  jsonl,
  storageKey,
  disabled = false,
  presentation,
  onAction
}: {
  jsonl: string;
  storageKey?: string;
  disabled?: boolean;
  presentation?: string;
  onAction: (name: string, context: Record<string, unknown>) => void | Promise<void>;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const host = useRef<HTMLDivElement>(null);
  const action = useRef(onAction);
  const inactive = useRef(disabled);
  inactive.current = disabled;
  action.current = onAction;
  const [error, setError] = useState<string>();
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const processor = new MessageProcessor<LitComponentApi>(
      [basicCatalog, sessionA2uiCatalog],
      (event) => {
        if (!inactive.current) return action.current(event.name, event.context);
      }
    );
    setError(undefined);
    const subscriptions: { unsubscribe(): void }[] = [];
    try {
      processor.processMessages(
        jsonl
          .split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => A2uiMessageSchema.parse(JSON.parse(line)))
      );
      if (processor.getSurfaces().size === 0) throw new Error('A2UI 没有剩余的表面。');
      // History can contain streams admitted before final-state validation.
      // Validate every surface before appending any of them to avoid partial UI.
      for (const surface of processor.getSurfaces().values()) {
        surface.componentsModel.validateTopology({
          allowMissingRoot: false,
          allowDanglingReferences: false,
          allowOrphanComponents: false
        });
      }
      for (const surface of processor.getSurfaces().values()) {
        const key = storageKey ? `${storageKey}:${surface.id}` : undefined;
        if (key) {
          try {
            const saved = JSON.parse(window.sessionStorage.getItem(key) ?? 'null') as {
              jsonl?: string;
              data?: unknown;
            } | null;
            if (
              saved?.jsonl === jsonl &&
              saved.data &&
              typeof saved.data === 'object' &&
              !Array.isArray(saved.data)
            ) {
              surface.dataModel.set('/', saved.data);
            }
          } catch {
            /* An unavailable or stale draft never prevents rendering. */
          }
          subscriptions.push(
            surface.dataModel.subscribe('/', (data) => {
              try {
                window.sessionStorage.setItem(key, JSON.stringify({ jsonl, data }));
              } catch {
                /* The in-memory draft remains editable. */
              }
            })
          );
        }
        const view = new A2uiElement();
        view.surface = surface;
        element.append(view);
        void view.updateComplete.then(() => {
          if (!view.isConnected || !view.shadowRoot) return;
          const style = document.createElement('style');
          style.textContent =
            controlsStyles +
            // companion.prompt tolerates a surface written by the retired companion layer.
            (presentation === 'companion.prompt' || presentation === 'genui:user.prompt@1.0.0'
              ? userPromptStyles
              : '');
          view.shadowRoot.append(style);
          // The upstream TextField currently renders an unassociated label.
          // Keep its native input and data binding; expose that visible label
          // to assistive technology without generating an entity or DOM ID.
          const labelFields = () => {
            for (const field of view.shadowRoot!.querySelectorAll('a2ui-basic-textfield')) {
              const label = field.querySelector('label')?.textContent?.trim();
              const input = field.querySelector('input, textarea');
              if (label && input) input.setAttribute('aria-label', label);
            }
          };
          labelFields();
          const observer = new MutationObserver(labelFields);
          observer.observe(view.shadowRoot, {
            childList: true,
            subtree: true,
            characterData: true
          });
          subscriptions.push({ unsubscribe: () => observer.disconnect() });
        });
      }
    } catch (cause) {
      console.warn('A2UI surface failed to render', cause);
      setError('界面暂时无法显示，请刷新后重试。');
    }
    return () => {
      element.replaceChildren();
      subscriptions.forEach((subscription) => subscription.unsubscribe());
      processor.dispose();
    };
  }, [jsonl, storageKey, presentation]);
  return (
    <div className="sess-a2ui" aria-label={interfaceCopy('A2UI 界面')}>
      <div ref={host} inert={disabled} aria-disabled={disabled || undefined} />
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
    </div>
  );
}
