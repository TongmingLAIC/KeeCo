import type { ModelConnector } from '../../../composition/slots/model.connector.js';
import {
  ArkModelConnection,
  registerArkConnectionRoutes
} from '../volcengine-ark/service/index.js';

declare module '../../../composition/slots/model.connector.js' {
  interface ModelConnectorOptions {
    arkConnection?: ArkModelConnection;
  }
}
const register: ModelConnector = (app, host, options) =>
  registerArkConnectionRoutes(app, {
    ...host,
    ark: options.arkConnection ?? (options.localConnections ? new ArkModelConnection() : undefined)
  });
export default { order: 0, value: register };
