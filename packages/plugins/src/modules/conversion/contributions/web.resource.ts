import {
  SqlConversionAuditWriter,
  SqlConversionStore,
  SqlConversionTransactor,
  composeConversionPorts,
  type ConversionService
} from '@keeco/conversion';
import { postgresEngine } from '@keeco/storage';
import type { WebResource } from '../../../composition/slots/web.resource.js';
import { conversionRegistration } from '../capabilities/conversion.registration.js';

declare module '../../../composition/slots/web.resource.js' {
  interface WebResources {
    conversion?: {
      ports: Parameters<typeof composeConversionPorts>[0];
      register(service: ConversionService): void;
    };
  }
}

const mount: WebResource = async ({ pool, composition, conversion }) => {
  if (!conversion) return;
  const engine = postgresEngine(pool, { detached: true });
  const fiber = await composition.mount(
    conversionRegistration({
      store: new SqlConversionStore(engine),
      transactor: new SqlConversionTransactor(engine),
      audit: new SqlConversionAuditWriter(engine),
      ...composeConversionPorts(conversion.ports)
    })
  );
  conversion.register(fiber.ctx.conversion.conversion);
};
export default { order: 0, value: mount };
