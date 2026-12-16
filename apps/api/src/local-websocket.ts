import { createServer } from 'node:http';
import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';

const routesByApp = new WeakMap<FastifyInstance, Map<string, string>>();

export function hasLocalWebsocketRoute(app: FastifyInstance, path: string): boolean {
  return routesByApp.get(app)?.has(path) === true;
}

/** One WS dispatcher per app, separate from the Vite HMR upgrade owner. */
export function registerLocalWebsocket(app: FastifyInstance, path: string, protocol: string): void {
  let routes = routesByApp.get(app);
  if (!routes) {
    routes = new Map();
    routesByApp.set(app, routes);
    const allowed = routes;
    const dispatch = createServer();
    app.register(websocket, {
      options: {
        server: dispatch,
        maxPayload: 1 << 20,
        handleProtocols: (protocols, request) => {
          const expected = allowed.get((request.url ?? '').split('?')[0]!);
          return expected && protocols.has(expected) ? expected : false;
        }
      },
      preClose(done) {
        for (const client of this.websocketServer.clients) client.terminate();
        this.websocketServer.close(done);
      }
    });
    app.server.on('upgrade', (request, socket, head) => {
      if (!socket.destroyed && allowed.has((request.url ?? '').split('?')[0]!))
        dispatch.emit('upgrade', request, socket, head);
    });
  }
  routes.set(path, protocol);
}
