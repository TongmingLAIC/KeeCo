import type {
  MobileHost,
  MobileEntry as TrustedEntryHandler
} from '../../../composition/slots/mobile.host.js';
import { mobilePersonalPayloads } from '@keeco/contracts/mobile-native-bridge';
import {
  PersonalContactRepository,
  personalContactsMigration,
  type ContactRow
} from '../personal-repository.js';
import {
  personalContactInvalid,
  personalContactRefusal,
  personalContactRoutes,
  type PersonalContactRouteContext
} from '../personal-routes.js';
import { RouteError } from '@keeco/contracts/host-route';
import { applyPersonalContactsSchema } from '@keeco/local-schema';
import { refused, trustedRouteEntry } from '@keeco/plugin-platform/composition/portable';

export default {
  order: 10,
  value: {
    domain: 'directory',
    application: true,

    local: {
      destination: '本机通讯录',
      prepare: (driver) => applyPersonalContactsSchema(driver, personalContactsMigration),
      async probe(driver) {
        await driver.query('SELECT 1 FROM personal_contacts LIMIT 1');
      },
      open(application) {
        const entries = new Map<string, TrustedEntryHandler>();
        for (const route of personalContactRoutes)
          entries.set(
            route.operation,
            trustedRouteEntry<PersonalContactRouteContext>(route, {
              payload: mobilePersonalPayloads[route.operation],
              invalid: refused(personalContactInvalid()),
              failure: (error) =>
                refused(
                  personalContactRefusal(error) ??
                    // An unnamed failure here is the host withdrawing this application's admission.
                    new RouteError(
                      409,
                      'directory_access_denied',
                      '内容或权限已变化，请重新打开后重试。'
                    )
                ),
              async context() {
                const { owner, driver } = await application.admit(route.capability);
                const repo = new PersonalContactRepository(
                  async (sql, values) =>
                    (await driver.query(sql.replace(/\bsubject_id\b/g, 'owner_id'), values))
                      .rows as unknown as ContactRow[]
                );
                return {
                  list: (input) => repo.list(owner.ownerId, input),
                  create: (input) => repo.create(owner.ownerId, input),
                  update: (id, input) => repo.update(owner.ownerId, id, input),
                  remove: (id, input) => repo.remove(owner.ownerId, id, input.expectedRevision)
                };
              }
            })
          );
        return { entries };
      }
    }
  } satisfies MobileHost
};
