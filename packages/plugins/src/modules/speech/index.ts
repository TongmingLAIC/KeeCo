import type { Plugin } from '@keeco/cordis';
import type { SqliteDatabase } from '@keeco/storage/local';
import {
  AsrService,
  AsrError,
  openSqliteAsrStore,
  type AsrAccountCipher,
  type AsrStore,
  type AsrClientFactory,
  type AsrStreamClient,
  type UpdateAsrPreferenceInput
} from '@keeco/asr';

/** Provider-neutral stream ownership; HTTP and future transports share this service. */
export class SpeechService extends AsrService {
  private closing = false;
  private clients = new Set<AsrStreamClient>();
  private opening = new Set<Promise<unknown>>();
  constructor(
    store: AsrStore,
    private readonly database: SqliteDatabase,
    dial?: AsrClientFactory
  ) {
    super(store, dial);
  }
  private assertActive() {
    if (this.closing) throw new AsrError('asr_unavailable', '语音服务暂不可用。');
  }
  override updatePreference(scope: string, accountId: string, input: UpdateAsrPreferenceInput) {
    this.assertActive();
    return this.database.coordinate(`asr:${accountId}`, () => {
      this.assertActive();
      return super.updatePreference(scope, accountId, input);
    });
  }
  override openStream(scope: string, accountId: string) {
    return this.ownStream(() => super.openStream(scope, accountId));
  }
  ownStream<T extends { client: AsrStreamClient }>(open: () => Promise<T>): Promise<T> {
    const task = this.openManagedStream(open);
    this.opening.add(task);
    return task.finally(() => this.opening.delete(task));
  }
  private async openManagedStream<T extends { client: AsrStreamClient }>(
    open: () => Promise<T>
  ): Promise<T> {
    this.assertActive();
    const result = await open();
    if (this.closing) {
      try {
        await result.client.close();
      } catch (error) {
        throw new AggregateError([error], 'Late speech stream cleanup failed', { cause: error });
      }
      this.assertActive();
    }
    const client = result.client;
    let closed: Promise<void> | undefined;
    const managed: AsrStreamClient = {
      sendAudio: (pcm) => {
        this.assertActive();
        return client.sendAudio(pcm);
      },
      finish: () => client.finish(),
      events: () => client.events(),
      close: () =>
        (closed ??= client.close().then(() => {
          this.clients.delete(managed);
        }))
    };
    this.clients.add(managed);
    return { ...result, client: managed };
  }
  async dispose() {
    this.closing = true;
    const [opening, results] = await Promise.all([
      Promise.allSettled([...this.opening]),
      Promise.allSettled([...this.clients].map((client) => client.close()))
    ]);
    results.push(
      ...(opening.filter(
        (result) => result.status === 'rejected' && result.reason instanceof AggregateError
      ) as PromiseRejectedResult[])
    );
    const errors = results.filter((result) => result.status === 'rejected');
    if (errors.length)
      throw new AggregateError(
        errors.map((result) => result.reason),
        'Speech cleanup failed'
      );
  }
}
declare module '@keeco/cordis' {
  interface Context {
    speech: SpeechService;
  }
}
export function createSpeechPlugin(options: {
  secrets: AsrAccountCipher;
  dial?: AsrClientFactory;
}): Plugin.Object {
  return {
    name: 'keeco-speech',
    inject: ['sqliteDatabase'],
    provide: ['speech'],
    async apply(ctx) {
      const store = await openSqliteAsrStore(ctx.sqliteDatabase, options.secrets);
      const service = new SpeechService(store, ctx.sqliteDatabase, options.dial);
      ctx.effect(() => () => service.dispose());
      ctx.provide('speech', service);
    }
  };
}
