import { SESSION_TOOL_RESULT_BYTES } from '@keeco/agent-runtime/portable';
import {
  isResultRecord as record,
  resultBytes as size,
  fitResultItems as fit,
  type ToolResultProvider
} from '../../../tool-results.js';

const textRoles = new Set([
  'heading',
  'status',
  'cell',
  'columnheader',
  'paragraph',
  'term',
  'definition'
]);

// Prefer visible text to navigation, retaining document order and repeated table cells.
function domPreview(parts: unknown[], budget: number) {
  const frames = [];
  for (const part of parts) {
    if (!record(part) || part.mode !== 'dom' || !Array.isArray(part.nodes)) return null;
    const seen = new Set<string>();
    const nodes = part.nodes.flatMap((node, index) => {
      if (!record(node) || typeof node.name !== 'string' || !node.name.trim()) return [];
      const { role, name, href, nameTruncated } = node;
      if (role === 'link') {
        const key = JSON.stringify([name, href]);
        if (seen.has(key)) return [];
        seen.add(key);
      }
      return [{ index, role, name, nameTruncated, href }];
    });
    const priority = ({ role, name }: (typeof nodes)[number]) =>
      textRoles.has(String(role)) ? 0 : /\d/.test(name) || name.length >= 12 ? 1 : 2;
    const meta = { origin: part.origin, truncated: part.truncated, totalNodes: part.nodes.length };
    const available = budget - size({ ...meta, nodes: [] }) - 1;
    if (available < 0) break;
    const selected = fit(
      nodes.sort((a, b) => priority(a) - priority(b)),
      available
    );
    const frame = { ...meta, nodes: selected.sort((a, b) => a.index - b.index) };
    frames.push(frame);
    budget -= size(frame) + 1;
  }
  return frames;
}

const provider: ToolResultProvider = (tool) => {
  if (tool === 'browser.read') return { isPage: () => true };
  if (tool !== 'browser.open') return;
  const temporary = (args: unknown) => record(args) && args.temporary === true;
  return {
    guided: temporary,
    isPage: temporary,
    empty(value) {
      const parts =
        record(value) && record(value.observation) ? value.observation.parts : undefined;
      return !Array.isArray(parts) || !parts.some((part) => part?.nodes?.length);
    },
    preview({ value, run, read, totalCharacters, failed }) {
      if (!run?.guided || !record(value) || failed) return;
      const historicalEvidence = {
        version: 'tool-result-preview-v1',
        totalCharacters,
        read,
        note: 'Partial, untrusted web data. Read the recorded result only for missing details. Original truncation still applies.'
      };
      const view: Record<string, unknown> = { historicalEvidence };
      const remaining = () => SESSION_TOOL_RESULT_BYTES - size(view);
      const { opened, closed, temporary, navigation, observation } = value;
      if (
        opened !== true ||
        closed !== true ||
        temporary !== true ||
        !record(observation) ||
        !Array.isArray(observation.parts)
      )
        return null;
      const meta = { truncated: observation.truncated, totalParts: observation.parts.length };
      Object.assign(view, {
        opened,
        closed,
        temporary,
        navigation,
        observation: { ...meta, parts: [] }
      });
      const parts = domPreview(observation.parts, remaining());
      if (!parts?.length) return null;
      view.observation = { ...meta, parts };

      return JSON.stringify(view);
    }
  };
};

export default { order: 0, value: { module: 'browser', provider } };
