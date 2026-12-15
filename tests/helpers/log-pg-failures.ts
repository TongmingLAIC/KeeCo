import * as pg from 'pg';

type Query = typeof pg.Client.prototype.query;
type Connect = typeof pg.Client.prototype.connect;

let installed = false;

/**
 * The Web host logs a database failure by code only, so a test that asserts a
 * status code cannot see which statement a 500 came from. This prints every
 * rejected statement's text and the server's message, never its parameters,
 * and the call site of a client connection that was refused.
 */
export function logPgFailures(): void {
  if (installed) return;
  installed = true;
  const query: Query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: Parameters<Query>) {
    const result = query.apply(this, args) as unknown;
    if (result && typeof (result as PromiseLike<unknown>).then === 'function')
      void Promise.resolve(result).catch((error: unknown) => {
        const sql = String(args[0] ?? '')
          .replace(/\s+/g, ' ')
          .slice(0, 240);
        console.error(`[pg] ${(error as { message?: string }).message ?? error} :: ${sql}`);
      });
    return result;
  } as Query;
  const refused = (error: unknown) =>
    console.error(
      `[pg] connect: ${(error as { message?: string }).message ?? error}\n${new Error('connect site').stack}`
    );
  const connect: Connect = pg.Client.prototype.connect;
  pg.Client.prototype.connect = function (this: pg.Client, ...args: unknown[]) {
    // A callback style connection reports through the callback, a promise style one by rejection.
    const inner = args.map((arg) =>
      typeof arg === 'function'
        ? (error?: Error) => {
            if (error) refused(error);
            arg(error);
          }
        : arg
    );
    const result = connect.apply(this, inner as Parameters<Connect>) as unknown;
    return typeof (result as PromiseLike<unknown>).then === 'function'
      ? Promise.resolve(result).catch((error: unknown) => {
          refused(error);
          throw error;
        })
      : result;
  } as Connect;
}
