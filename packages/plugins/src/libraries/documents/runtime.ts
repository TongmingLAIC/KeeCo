import type { ApplicationInvocation, NativeToolDispatchReference } from '@keeco/contracts';
import type { BuiltinToolContribution } from '../../modules/types.js';
import type { DocumentActor } from '@keeco/document/portable';
import type { InstructionSkillArtifacts, SkillService } from '@keeco/skills';
import type {
  OfficeInvocationContext,
  AttachmentTextExtraction,
  AttachmentUnderstanding,
  OfficeServiceOptions,
  OfficeTemplatePort
} from '@keeco/office';
import type {} from '@keeco/cordis';
export type OfficeNativeAuthorizer = (
  run: Parameters<BuiltinToolContribution['run']>[1],
  capability: string,
  args: Record<string, unknown>,
  native: NativeToolDispatchReference | undefined
) => Promise<Extract<ApplicationInvocation, { kind: 'agent' }>>;

export interface OfficePluginOptions extends Omit<OfficeServiceOptions, 'compute'> {
  skills?: SkillService;
  skillArtifacts?: InstructionSkillArtifacts;
}
export interface OfficeHost {
  readonly released: boolean;
  probe(): {
    version: '0.1.0';
    abi: string;
    incarnation: string;
  };
  invokeWithContext(
    context: OfficeInvocationContext,
    operation: string,
    body: string,
    key: string
  ): Promise<unknown>;
  invoke(actor: DocumentActor, operation: string, body: string, key: string): Promise<unknown>;
  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  renderAttachmentPages(
    actor: DocumentActor,
    attachmentId: string,
    range?: {
      fromPage?: number;
      count?: number;
    },
    signal?: AbortSignal
  ): Promise<{
    attachmentId: string;
    contentDigest: string;
    pageCount: number;
    nextPage: number | null;
    coverage: string;
    pages: {
      page: number;
      width: number;
      height: number;
      attachmentId: string;
      name: string;
      byteSize: number;
      mimeType: string;
      digest: string;
    }[];
  }>;
  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  understandAttachment(
    actor: DocumentActor,
    attachmentId: string,
    target?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<AttachmentUnderstanding>;
  /** Trusted read-only parser entry, with owner-scoped bytes and the same bounded compute host. */
  extractAttachmentText(
    actor: DocumentActor,
    attachmentId: string
  ): Promise<AttachmentTextExtraction>;
  /** Trusted resource owners supply authorized bytes; this never opens filesystem paths. */
  extractFileText(
    name: string,
    content: Uint8Array,
    signal?: AbortSignal
  ): Promise<AttachmentTextExtraction>;
  /** Owners must supply freshly authorized bytes. This only checks actual parser
   * results; a miss never parses, grants access or trusts a supplied digest. */
  withCachedFileText<T>(
    task: (
      lookup: (name: string, content: Uint8Array) => AttachmentTextExtraction | undefined
    ) => Promise<T>
  ): Promise<T>;
  readonly available: boolean;
  close(): Promise<void>;
}
declare module '@keeco/cordis' {
  interface Context {
    office: OfficeHost;
  }
}
export interface OfficeTemplateCatalog extends OfficeTemplatePort {
  list(
    actor: DocumentActor,
    filter: Parameters<OfficeTemplatePort['list']>[1],
    revisions?: ReadonlyMap<string, string>
  ): ReturnType<OfficeTemplatePort['list']>;
  bindLocalLibrary(
    view: (actor: DocumentActor) => Promise<ReadonlyMap<string, { state: string; path: string }>>
  ): void;
}
export interface TemplateBlobPort {
  get(tenantId: string, artifactId: string): Promise<Uint8Array>;
}
