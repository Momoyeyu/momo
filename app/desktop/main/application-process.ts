import {
  MessageChannelMain,
  utilityProcess,
  type WebFrameMain,
} from "electron";
import path from "node:path";
import { DesktopChannel, type RuntimeConnection } from "../contracts.ts";
import { launchPluginHost } from "./plugin-process.ts";

interface Options {
  root: string;
  command: string;
  dataDir: string;
  resourcesDir: string;
  onFailure(): void;
}

/** Main supervises the two utilities. Only the current trusted frame receives a port. */
export class ApplicationProcess {
  private core?: Electron.UtilityProcess;
  private plugins?: ReturnType<typeof launchPluginHost>;
  private starting?: Promise<RuntimeConnection>;
  private stopping?: Promise<void>;
  private finished?: Promise<void>;
  private cancelStartup?: () => void;
  private ready = false;
  language?: string;

  constructor(private readonly options: Options) {}

  start() {
    if (this.stopping) return Promise.reject(Error("Application stopped"));
    return (this.starting ??= this.launch());
  }

  private async launch(): Promise<RuntimeConnection> {
    const { root, command, dataDir, resourcesDir } = this.options;
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^(ELECTRON_|MOMO_|NODE_|PYTHON)/.test(name),
      ),
    );
    let core: Electron.UtilityProcess;
    try {
      core = utilityProcess.fork(
        path.join(__dirname, "../../core/entry.js"),
        [],
        {
          serviceName: "momo Application",
          stdio: "ignore",
          env,
        },
      );
    } catch {
      throw Error("Could not launch application processes");
    }
    this.core = core;
    this.finished = new Promise((resolve) =>
      core.once("exit", () => {
        this.core = undefined;
        resolve();
      }),
    );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail("Application startup timed out"),
        55000,
      );
      const fail = (reason: string) => {
        clearTimeout(timer);
        this.cancelStartup = undefined;
        const running = this.ready;
        this.ready = false;
        if (!running) reject(Error(reason));
        if (this.stopping) return;
        // Revoke the live sibling immediately. A failure dialog may remain
        // open indefinitely and must never keep the old document operational.
        void this.stop().catch(() =>
          console.error("Application shutdown failed"),
        );
        if (running) this.options.onFailure();
      };
      this.cancelStartup = () => fail("Application startup cancelled");
      core.once("exit", () => fail("Application runtime stopped"));
      core.on("message", (message) => {
        if (this.stopping || this.core !== core) return;
        if (message?.type === "locale") {
          this.language = message.lang;
        } else if (message?.type === "ready") {
          if (
            this.ready ||
            typeof message.instanceId !== "string" ||
            !message.instanceId
          )
            return fail("Invalid application readiness");
          clearTimeout(timer);
          this.cancelStartup = undefined;
          this.ready = true;
          resolve({
            transport: "message-port",
            instanceId: message.instanceId,
          });
        } else if (message?.type === "failed") {
          fail("Application initialization failed");
        }
      });
      try {
        this.plugins = launchPluginHost(
          path.join(root, "plugin-host/src/index.mjs"),
          () => fail("Plugin host stopped"),
        );
        core.postMessage(
          { type: "init", root, command, dataDir, resourcesDir },
          [this.plugins.port],
        );
      } catch {
        fail("Could not launch application processes");
      }
    });
  }

  connect(frame: WebFrameMain) {
    if (!this.ready || !this.core || this.stopping)
      throw Error("Application unavailable");
    const { port1, port2 } = new MessageChannelMain();
    try {
      this.core.postMessage({ type: "connect" }, [port1]);
      frame.postMessage(DesktopChannel.RuntimePort, null, [port2]);
    } catch (error) {
      port1.close();
      port2.close();
      throw error;
    }
  }

  private async stopCore(core: Electron.UtilityProcess) {
    const timer = setTimeout(() => core.kill(), 12000);
    try {
      try {
        core.postMessage({ type: "stop" });
      } catch {
        core.kill();
      }
      await this.finished;
    } finally {
      clearTimeout(timer);
    }
  }

  stop() {
    return (this.stopping ??= Promise.resolve().then(async () => {
      this.cancelStartup?.();
      this.ready = false;
      try {
        if (this.core) await this.stopCore(this.core);
      } finally {
        await this.plugins?.stop();
        this.plugins = undefined;
      }
    }));
  }
}
