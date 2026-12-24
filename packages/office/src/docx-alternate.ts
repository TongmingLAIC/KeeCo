import { attr, directChildren, type XmlElement } from '@keeco/office-kernel';

export const MARKUP_COMPAT = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

/**
 * Namespaces this reader can actually interpret. `mc:Choice/@Requires` lists the
 * namespaces a consumer must understand to select that branch, so a Choice is
 * only active when *every* prefix it names resolves to one of these. Otherwise
 * the branch's content would be dropped or misread, and the `mc:Fallback` — the
 * copy an unaware consumer is meant to see — is the correct pick.
 */
const SUPPORTED_NAMESPACES = new Set([
  MARKUP_COMPAT,
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main', // w
  'http://schemas.microsoft.com/office/word/2010/wordml', // w14
  'http://schemas.openxmlformats.org/drawingml/2006/main', // a
  'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing', // wp
  'http://schemas.openxmlformats.org/drawingml/2006/picture', // pic
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships', // r
  'http://schemas.openxmlformats.org/package/2006/relationships',
  'urn:schemas-microsoft-com:vml', // v
  'http://schemas.microsoft.com/office/word/2010/wordprocessingShape', // wps
  'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup', // wpg
  'http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas', // wpc
  'http://schemas.microsoft.com/office/drawing/2010/main' // a14
]);

/** The prefix→URI bindings an element adds on top of the ones its ancestors declared. */
export function namespaceScope(
  element: XmlElement,
  inherited?: ReadonlyMap<string, string>
): Map<string, string> {
  const scope = new Map(inherited);
  for (const item of element.attrs) {
    if (item.rawName === 'xmlns') scope.set('', item.value);
    else if (item.rawName.startsWith('xmlns:')) scope.set(item.rawName.slice(6), item.value);
  }
  return scope;
}

/**
 * Every element's in-scope namespace bindings, keyed by the parsed element. The
 * parsed tree carries no parent link, so a caller that must resolve a
 * `mc:Choice/@Requires` prefix builds this once per parsed part and hands it to
 * the text, image and offset readers. Bindings are only copied where an element
 * actually declares one, so the walk stays linear in the number of declarations.
 */
export function namespaceScopes(root: XmlElement): WeakMap<XmlElement, Map<string, string>> {
  const scopes = new WeakMap<XmlElement, Map<string, string>>();
  const visit = (element: XmlElement, inherited: Map<string, string>): void => {
    const declared = element.attrs.some((item) => item.rawName.startsWith('xmlns'))
      ? namespaceScope(element, inherited)
      : inherited;
    scopes.set(element, declared);
    for (const node of element.children) if (node.kind === 'element') visit(node, declared);
  };
  visit(root, new Map());
  return scopes;
}

/**
 * The branch of an `mc:AlternateContent` a consuming application would read: the
 * first `mc:Choice` whose `Requires` namespaces are all supported, else the
 * `mc:Fallback`. Text extraction, image discovery and offset counting must all
 * agree on this, or a document with an unknown Choice loses its fallback text.
 */
export function activeAlternateBranch(
  element: XmlElement,
  scopes: WeakMap<XmlElement, Map<string, string>> | ReadonlyMap<string, string>
): XmlElement | undefined {
  // Accept either the per-element index or a single scope, so a caller deep in a
  // walk can pass the index without threading it through every helper.
  const bindings = (prefix: string): string =>
    scopes instanceof WeakMap
      ? (scopes.get(element)?.get(prefix) ?? '')
      : (scopes.get(prefix) ?? '');
  for (const choice of directChildren(element, MARKUP_COMPAT, 'Choice')) {
    const requires = (attr(choice, 'Requires') ?? '').trim().split(/\s+/).filter(Boolean);
    if (
      requires.length > 0 &&
      requires.every((prefix) => SUPPORTED_NAMESPACES.has(bindings(prefix)))
    )
      return choice;
  }
  return directChildren(element, MARKUP_COMPAT, 'Fallback')[0];
}
