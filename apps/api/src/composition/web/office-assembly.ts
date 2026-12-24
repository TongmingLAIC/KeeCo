import contributions, {
  type DocumentVersionPropagation,
  type WebDocumentContext,
  type WebDocumentContribution,
  type WebDocumentInstallation
} from '@keeco/plugins/composition/bindings/web.documents';
import type { PluginOperationExecutor } from '../../plugin-execution.js';
import type { CatalogsScope } from '../../web/catalogs.js';

type Skills = NonNullable<CatalogsScope['skills']>;
type DocumentContext = WebDocumentContext<Skills>;

export interface OfficeAssemblyDeps extends Omit<
  DocumentContext,
  'documentStore' | 'documentAttachments' | 'versionPropagation'
> {
  readonly documentStore: DocumentContext['documentStore'] | null;
  readonly documentAttachments: DocumentContext['documentAttachments'] | null;
  readonly localTrustedExecutors: PluginOperationExecutor[];
  readonly officeVersionPropagation: () => DocumentVersionPropagation | null;
}

export interface OfficeAssembly {
  readonly officeRuntime: Pick<WebDocumentInstallation, 'executor' | 'service'> | null;
  readonly officeFiber: WebDocumentInstallation['fiber'] | null;
  readonly officeHost: WebDocumentInstallation['service'] | null;
  readonly officeUseWrites: WebDocumentInstallation['writes'];
  readonly collaborationOfficeTarget: WebDocumentInstallation['target'];
}

export async function assembleOffice(
  deps: OfficeAssemblyDeps,
  providers: readonly WebDocumentContribution<Skills>[] = contributions
): Promise<OfficeAssembly> {
  if (providers.length > 1) throw new Error('Multiple web document providers');
  const [install] = providers;
  const {
    documentStore,
    documentAttachments,
    localTrustedExecutors,
    officeVersionPropagation,
    ...ports
  } = deps;
  const mounted =
    install && documentStore && documentAttachments
      ? await install({
          ...ports,
          documentStore,
          documentAttachments,
          versionPropagation: officeVersionPropagation
        })
      : null;
  if (mounted) localTrustedExecutors.push(mounted.executor);
  return {
    officeRuntime: mounted ? { executor: mounted.executor, service: mounted.service } : null,
    officeFiber: mounted?.fiber ?? null,
    officeHost: mounted?.service ?? null,
    officeUseWrites: mounted?.writes ?? null,
    collaborationOfficeTarget: mounted?.target ?? null
  };
}
