import registrations, {
  type AccountResourceHost,
  type AccountResourceRegistration
} from '@keeco/plugins/composition/bindings/personal.account-resources';
import type { FastifyInstance } from 'fastify';

export function registerLocalAccountResources(app: FastifyInstance, deps: AccountResourceHost) {
  const providers: readonly AccountResourceRegistration[] = registrations;
  for (const register of providers) register(app, deps);
}
