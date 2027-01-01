type Release = { name: string; close: () => Promise<unknown> | unknown };

/** Application bootstrap owns resources until Fastify's close hooks take over. */
export class ApiStartupCleanup {
  private readonly borrowers: Release[] = [];
  private runtime: Release | null = null;
  private pool: Release | null = null;
  private handedOff = false;

  ownRuntime(close: Release['close']): void {
    this.runtime = { name: 'cordis-runtime', close };
  }

  ownPool(close: Release['close']): void {
    this.pool = { name: 'postgres-pool', close };
  }

  borrow(name: string, close: Release['close']): void {
    this.borrowers.push({ name, close });
  }

  handoff(): void {
    this.handedOff = true;
  }

  async abort(cause: unknown): Promise<never> {
    if (this.handedOff) throw cause;
    this.handedOff = true;
    const failures: { name: string; reason: unknown }[] = [];
    for (const resource of [...this.borrowers]
      .reverse()
      .concat(this.runtime ? [this.runtime] : [], this.pool ? [this.pool] : [])) {
      try {
        await resource.close();
      } catch (reason) {
        failures.push({ name: resource.name, reason });
      }
    }
    if (failures.length)
      throw new AggregateError(
        [cause, ...failures.map((failure) => failure.reason)],
        `API 启动失败且清理不完整：${failures.map((failure) => failure.name).join(', ')}`,
        { cause }
      );
    throw cause;
  }
}
