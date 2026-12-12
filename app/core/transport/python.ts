import { randomBytes } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { FrameDecoder, sendFrame } from "./framing.ts";

export interface PythonOptions {
  command: string;
  args?: string[];
  dataDir: string;
  resourcesDir: string;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  onFailure?: () => void;
}

/** All accesses to the compatibility worker stay inside the application utility. */
export class PythonWorker {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: Promise<void>;
  private stopping?: Promise<void>;
  private exited?: Promise<void>;
  private ready = false;
  private failed = false;

  constructor(
    private readonly options: PythonOptions,
    private readonly receive: (message: unknown, body: Uint8Array) => void,
  ) {}

  get pid() {
    return this.child?.pid;
  }

  start(): Promise<void> {
    if (this.failed)
      return Promise.reject(
        Error("Backend stopped; restart momo to reconnect."),
      );
    this.pending ??= this.launch().catch(async (error) => {
      await this.stop();
      throw error;
    });
    return this.pending;
  }

  send(header: object, body?: Uint8Array) {
    const child = this.child;
    if (!child || !child.stdin.writable) throw Error("Worker unavailable");
    sendFrame(child.stdin, header, body);
  }

  private launch(): Promise<void> {
    const nonce = randomBytes(32).toString("hex");
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(MOMO_|PYTHON|NODE_OPTIONS|ELECTRON_)/.test(key)) delete env[key];
    }
    const child = (this.child = spawn(
      this.options.command,
      [
        ...(this.options.args ?? []),
        "--data-dir",
        this.options.dataDir,
        "--resources-dir",
        this.options.resourcesDir,
        "--stdio",
      ],
      {
        env: {
          ...env,
          MOMO_DESKTOP_NONCE: nonce,
          MOMO_DESKTOP_TOKEN: randomBytes(32).toString("hex"),
        },
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    ));
    this.exited = new Promise((resolve) => {
      child.once("error", () => resolve());
      child.once("exit", () => resolve());
    });
    let diagnostic = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      diagnostic = (diagnostic + chunk).slice(-8192);
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Backend startup timed out")),
        this.options.startupTimeoutMs ?? 55000,
      );
      const fail = (reason: string) => {
        clearTimeout(timer);
        if (!this.ready) reject(Error(reason));
        else if (!this.failed && !this.stopping) {
          this.failed = true;
          this.options.onFailure?.();
          void this.stop();
        }
      };
      const decoder = new FrameDecoder((value, bytes) => {
        if (!value || typeof value !== "object" || !("type" in value))
          throw Error("Malformed worker frame");
        if (value.type !== "ready") return this.receive(value, bytes);
        if (
          this.ready ||
          !("nonce" in value) ||
          value.nonce !== nonce ||
          !("pid" in value) ||
          value.pid !== child.pid
        )
          throw Error("Invalid worker identity");
        this.receive(value, bytes);
        clearTimeout(timer);
        this.ready = true;
        resolve();
      });
      child.stdout.on("data", (block) => {
        try {
          decoder.push(block);
        } catch {
          fail("Backend frame validation failed");
        }
      });
      child.stdin.on("error", () => fail("Backend pipe closed"));
      child.once("error", () => fail("Backend could not start"));
      child.once("exit", () => {
        const reason = /Library not loaded|No module named|dlopen\(/.test(
          diagnostic,
        )
          ? "Backend dependency missing; reinstall the application."
          : /already in use|another process/.test(diagnostic)
            ? "Backend data directory is in use; close its other owner."
            : "Backend exited before readiness";
        fail(reason);
      });
    });
  }

  stop(): Promise<void> {
    if (!this.child) return Promise.resolve();
    this.stopping ??= Promise.resolve()
      .then(() => this.reap())
      .finally(() => {
        this.stopping = undefined;
      });
    return this.stopping;
  }

  private async reap() {
    const child = this.child!;
    const force = () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null)
        return;
      if (process.platform === "win32") {
        const kill = spawn(
          "taskkill.exe",
          ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" },
        );
        kill.on("error", () => child.kill());
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const timer = setTimeout(force, this.options.shutdownTimeoutMs ?? 9000);
    try {
      // Keep stdin usable until host/agent shutdown callbacks have completed.
      if (child.stdin.writable) this.send({ type: "stop" });
      await this.exited;
    } finally {
      clearTimeout(timer);
      child.stdin.destroy();
      this.child = undefined;
      this.pending = undefined;
      this.ready = false;
    }
  }
}
