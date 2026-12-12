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
  private ready = false;
  language?: string;

  constructor(private readonly options: Options) {}

  start() {
    return (this.starting ??= this.launch());
  }

  private async launch(): Promise<RuntimeConnection> {
    const { root, command, dataDir, resourcesDir } = this.options;
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !/^(ELECTRON_|MOMO_|NODE_|PYTHON)/.test(name),
      ),
    );
    const core = (this.core = utilityProcess.fork(
      path.join(__dirname, "../../core/entry.js"),
      [],
      {
        serviceName: "momo Application",
        stdio: "ignore",
        env,
      },
    ));
    this.finished = new Promise((resolve) =>
      core.once("exit", () => resolve()),
    );
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => fail("Application startup timed out"),
        55000,
      );
      const fail = (reason: string) => {
        clearTimeout(timer);
        if (!this.ready) reject(Error(reason));
        else if (!this.stopping) {
          this.ready = false;
          this.options.onFailure();
        }
      };
      core.once("exit", () => fail("Application runtime stopped"));
      core.on("message", (message) => {
        if (message?.type === "locale") {
          this.language = message.lang;
        } else if (
          !this.stopping &&
          message?.type === "ready" &&
          typeof message.instanceId === "string"
        ) {
          clearTimeout(timer);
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

  stop() {
    return (this.stopping ??= Promise.resolve().then(async () => {
      const core = this.core;
      if (!core) return;
      this.ready = false;
      const timer = setTimeout(() => core.kill(), 12000);
      try {
        try {
          core.postMessage({ type: "stop" });
        } catch {
          if (core.pid) core.kill();
        }
        await this.finished;
      } finally {
        clearTimeout(timer);
        await this.plugins?.stop();
        this.core = undefined;
      }
    }));
  }
}
