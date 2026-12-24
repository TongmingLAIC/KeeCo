import { officeBytes, equalOfficeBytes } from './platform.js';
import { assertDocumentResources } from '@keeco/document/portable';
import {
  OfficeError,
  isTemplateStylePart,
  parseZip,
  readPartBytes,
  replaceZipParts,
  templateStyleDigests,
  writeZip,
  type KernelHost
} from '@keeco/office-kernel';
import { officePlatform } from './platform.js';

/** One bounded OPC package. Unchanged local records remain byte-for-byte intact. */
export class OoxmlPackage {
  private readonly archive;
  private readonly host: KernelHost;
  private readonly entries: Map<string, ReturnType<typeof parseZip>['entries'][number]>;

  constructor(
    private readonly content: Uint8Array,
    host: KernelHost = officePlatform().host
  ) {
    assertDocumentResources(content.length, 'Office 文件读取');
    if (content.length === 0)
      throw new OfficeError('packageRejected', 'Office 文件为空，无法读取 ZIP 文档包。');
    this.archive = parseZip(content);
    this.entries = new Map(this.archive.entries.map((entry) => [entry.name, entry]));
    this.host = host;
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  names(): string[] {
    return this.archive.entries.map((entry) => entry.name);
  }

  styleDigests(): Record<string, string> {
    return templateStyleDigests(
      this.names()
        .filter((name) => isTemplateStylePart(name))
        .map((name) => [name, this.part(name)]),
      (data) => this.host.sha256(data)
    );
  }

  part(name: string): Uint8Array {
    const entry = this.entries.get(name);
    if (!entry) throw new OfficeError('packageInvalid', `Office package is missing ${name}.`);
    return officeBytes(readPartBytes(entry, this.host));
  }

  replace(name: string, replacement: Uint8Array): Uint8Array {
    this.part(name);
    return this.replaceParts({ [name]: replacement });
  }

  replaceParts(replacements: Record<string, Uint8Array>): Uint8Array {
    const changed: Record<string, Uint8Array> = {};
    for (const [name, replacement] of Object.entries(replacements)) {
      assertDocumentResources(replacement.length, 'Office 文件处理');
      if (this.has(name) && equalOfficeBytes(this.part(name), replacement)) continue;
      changed[name] = replacement;
    }
    if (Object.keys(changed).length === 0) return this.content;
    const updated = writeZip(replaceZipParts(this.archive, changed).zip);
    assertDocumentResources(updated.length, 'Office 文件处理');
    return updated;
  }

  removeParts(names: readonly string[]): Uint8Array {
    const removed = new Set(names);
    if (removed.size !== names.length || removed.size === 0)
      throw new OfficeError('operationInvalid', 'Office part removal list is invalid.');
    for (const name of removed) this.part(name);
    const updated = writeZip({
      entries: this.archive.entries.filter((entry) => !removed.has(entry.name)),
      comment: this.archive.comment
    });
    assertDocumentResources(updated.length, 'Office 文件处理');
    return updated;
  }
}
