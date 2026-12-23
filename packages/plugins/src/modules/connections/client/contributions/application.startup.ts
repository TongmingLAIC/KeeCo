import { createElement, lazy } from 'react';
import { desktopConnectionProtocol, readDesktopConnectionLink } from '@keeco/contracts';
import type { ApplicationStartup } from '@keeco/shared/pluginUI/applicationStartup';

const ConnectionConfirmation = lazy(() =>
  import('../ConnectionConfirmation').then(({ ConnectionConfirmation }) => ({
    default: ConnectionConfirmation
  }))
);

export default {
  value: {
    localLink: {
      protocol: desktopConnectionProtocol,
      read: readDesktopConnectionLink,
      View: ({ target, onClose }) =>
        createElement(ConnectionConfirmation, {
          open: true,
          confirmService: true,
          connection: { kind: 'service', origin: target },
          onClose
        })
    }
  } satisfies ApplicationStartup
};
