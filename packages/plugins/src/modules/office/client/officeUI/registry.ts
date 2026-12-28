import { Service, type Context } from '@keeco/cordis';
import type { OfficeEditorContribution, OfficeEditorKind } from './contracts';

declare module '@keeco/cordis' {
  interface Context {
    officeEditors: OfficeEditorRegistry;
  }
}

/** Only trusted, bundled modules may register executable browser contributions. */
export class OfficeEditorRegistry extends Service {
  private readonly entries = new Map<
    OfficeEditorKind,
    OfficeEditorContribution<OfficeEditorKind>
  >();

  constructor(ctx: Context) {
    super(ctx, 'officeEditors');
  }

  register<K extends OfficeEditorKind>(ctx: Context, contribution: OfficeEditorContribution<K>) {
    if (contribution.contractVersion !== 1) throw new Error('不支持的 Office 编辑器契约。');
    if (
      !contribution.pluginKey ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(contribution.version)
    )
      throw new Error('Office 编辑器需要显式的插件标识和版本。');
    const previous = this.entries.get(contribution.kind);
    if (previous && previous.pluginKey !== contribution.pluginKey)
      throw new Error(`Office 编辑器 ${contribution.kind} 已有归属。`);
    if (previous?.version === contribution.version)
      throw new Error('Office 编辑器版本未变化时不能替换发布。');
    // A new release of the same owner atomically replaces the admission target.
    // Existing React bindings retain their resolved module and document session.
    const entry = Object.freeze({ ...contribution });
    return ctx.effect(() => {
      this.entries.set(contribution.kind, entry as OfficeEditorContribution<OfficeEditorKind>);
      return () => {
        if (this.entries.get(contribution.kind) === entry) this.entries.delete(contribution.kind);
      };
    });
  }

  resolve<K extends OfficeEditorKind>(kind: K): OfficeEditorContribution<K> {
    const entry = this.entries.get(kind);
    if (!entry) throw new Error(`Office 编辑器 ${kind} 不可用。`);
    return entry as OfficeEditorContribution<K>;
  }
}
