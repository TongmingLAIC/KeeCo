const TEMPLATE_STYLE_PART =
  /^(?:ppt\/theme\/|ppt\/slideMasters\/|ppt\/slideLayouts\/|ppt\/tableStyles\.xml$|word\/styles\.xml$|word\/numbering\.xml$|word\/theme\/|xl\/styles\.xml$|xl\/theme\/)/;

export function isTemplateStylePart(name: string): boolean {
  return TEMPLATE_STYLE_PART.test(name);
}

/** Hex digests of theme, master, layout and style parts. Slide, document and worksheet bodies are omitted. */
export function templateStyleDigests(
  parts: Iterable<[string, Uint8Array]>,
  sha256: (data: Uint8Array) => string
): Record<string, string> {
  const digests: Record<string, string> = {};
  for (const [name, bytes] of parts) {
    if (!isTemplateStylePart(name)) continue;
    digests[name] = sha256(bytes);
  }
  return digests;
}
