import type { SetupProvider } from '@keeco/contracts/omniroute/model-service-setup';
import type { catalogOperations } from '@keeco/shared/modelConfiguration';
import type { ModelServiceConnectionUi } from '@keeco/shared/modelServiceConnectionUi';
import { modelConnectionText, modelServiceText } from '@keeco/shared/modelServicePresentation';
import { modelServiceConnectionContributions } from '../plugins/catalog/modelServiceContributions';

type ConnectionDeclaration = Pick<SetupProvider, 'modelService' | 'credentials' | 'connection'>;

export interface ModelServiceRouteChoice extends ConnectionDeclaration {
  readonly label: string;
  readonly baseUrl: string;
  readonly protocol: (typeof catalogOperations)[number]['protocol'];
}

const services: Readonly<
  Record<string, Readonly<Partial<Record<string, ModelServiceConnectionUi>>>>
> = modelServiceConnectionContributions;

/** Shipped controls plus the content the endpoint declares, which the host renders itself. */
export interface ModelServiceConnectionContent extends ModelServiceConnectionUi {
  /** The declared credential when the endpoint accepts one, else every accepted credential. */
  credentialLabel?: string | undefined;
  credentialChoices?: readonly string[] | undefined;
  credentialHelp?: string | undefined;
  credentialUrl?: string | undefined;
  modelIdHelp?: string | undefined;
  modelIdPlaceholder?: string | undefined;
  documentationUrl?: string | undefined;
}

export function modelServiceConnectionUi(
  preset?: ConnectionDeclaration
): ModelServiceConnectionContent | undefined {
  if (!preset) return undefined;
  const { id, endpoint } = preset.modelService;
  const { connection } = preset;
  const credentials = (preset.credentials ?? []).map(({ label, labels }) =>
    modelServiceText(label, labels)
  );
  return {
    ...(Object.hasOwn(services, id) ? services[id]?.[endpoint] : undefined),
    credentialLabel: credentials.length === 1 ? credentials[0] : undefined,
    credentialChoices: credentials.length > 1 ? credentials : undefined,
    credentialHelp: modelConnectionText(connection, 'credentialHelp'),
    credentialUrl: connection?.credentialUrl,
    modelIdHelp: modelConnectionText(connection, 'modelIdHelp'),
    modelIdPlaceholder: modelConnectionText(connection, 'modelIdPlaceholder'),
    documentationUrl: connection?.documentationUrl
  };
}
