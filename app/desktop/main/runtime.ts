import type { RuntimeConnection } from "../contracts.ts";

type Backend = {
  start(): Promise<RuntimeConnection>;
  stop(): Promise<void>;
};

interface RuntimeOptions {
  createBackend(onFailure: () => void): Backend;
  active(): boolean;
  present(): Promise<void>;
  retry(error: unknown): Promise<boolean>;
  failed(isCurrent: () => boolean): void;
}

/** Owns the connection advertised to the renderer and the process that issued it. */
export class DesktopRuntime {
  private backend?: Backend;
  private connection?: RuntimeConnection;
  private stopping?: Promise<void>;
  private revision = 0;

  constructor(private readonly options: RuntimeOptions) {}

  get current(): RuntimeConnection | undefined {
    return this.connection;
  }

  get ownsBackend(): boolean {
    return Boolean(this.backend);
  }

  connect(): Promise<RuntimeConnection> {
    if (!this.options.active() || !this.connection || !this.backend)
      return Promise.reject(new Error("Backend unavailable"));
    return this.backend.start();
  }

  async open(): Promise<void> {
    let attempt = this.revision;
    await this.stopping;
    while (
      attempt === this.revision &&
      this.options.active() &&
      !this.backend
    ) {
      attempt = ++this.revision;
      let backend: Backend | undefined;
      try {
        const version = attempt;
        const isCurrent = () =>
          version === this.revision &&
          this.backend === backend &&
          this.options.active();
        backend = this.options.createBackend(() => {
          if (!isCurrent()) return;
          this.connection = undefined;
          this.options.failed(isCurrent);
        });
        this.backend = backend;
        const connection = await backend.start();
        if (!this.options.active() || attempt !== this.revision) return;
        this.connection = connection;
        await this.options.present();
        return;
      } catch (error) {
        // Once recovery starts, a late failure belongs to the retired renderer.
        if (attempt !== this.revision) return;
        const stopping = this.stop();
        attempt = this.revision;
        await stopping;
        if (
          attempt !== this.revision ||
          !this.options.active() ||
          !(await this.options.retry(error))
        )
          return;
      }
    }
  }

  stop(): Promise<void> {
    ++this.revision;
    this.connection = undefined;
    const backend = this.backend;
    if (!backend) return Promise.resolve();
    this.stopping ??= Promise.resolve()
      .then(() => backend.stop())
      .then(() => {
        if (this.backend === backend) this.backend = undefined;
      })
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }
}
