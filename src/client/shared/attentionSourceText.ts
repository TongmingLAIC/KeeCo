import { automationSignalSourceLabels } from '@keeco/contracts';
import type { Nodes, Root } from 'mdast';
import { interfaceCopy } from './interfaceCopy';

const labels: Readonly<Record<string, string>> = automationSignalSourceLabels;

// Match code spans and URLs as a whole to preserve references embedded in examples.
const sourceOrLiteral =
  /(`+)[\s\S]*?\1|(?:[a-z][\w+.-]*:\/\/|mailto:|\/)[^\s<>"，。；、（）]+|(?<![\w.@-])[\w-]+(?:\.[\w-]+)+@\d+(?![\w@-]|\.[\w-])/gi;

export function formatAttentionSourceText(text: string): string {
  if (!text.includes('@')) return text;
  return text.replace(sourceOrLiteral, (match) => {
    const id = match.startsWith('`') ? match.slice(1, -1) : match;
    return Object.hasOwn(labels, id) ? interfaceCopy(labels[id]!) : match;
  });
}

export function remarkAttentionSources() {
  function localize(node: Nodes): void {
    if (node.type === 'text') node.value = formatAttentionSourceText(node.value);
    else if ('children' in node)
      for (const [index, child] of node.children.entries()) {
        if (child.type === 'inlineCode' && Object.hasOwn(labels, child.value))
          node.children[index] = { type: 'text', value: interfaceCopy(labels[child.value]!) };
        else localize(child);
      }
  }
  return (tree: Root) => localize(tree);
}
