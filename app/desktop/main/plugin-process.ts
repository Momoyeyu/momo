import { MessageChannelMain, utilityProcess } from "electron";
import path from "node:path";

/** Main transfers the paired port once. No plugin arguments or results transit the window process. */
export function launchPluginHost(entryPath: string, onFailure: () => void) {
  const env: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "LC_ALL",
    "SystemRoot",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HOMEDRIVE",
    "HOMEPATH",
    "COMSPEC",
    "PATHEXT",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (process.platform === "darwin") {
    env.MOMO_NATIVE_CONTROL_EXECUTABLE = path.resolve(
      path.dirname(entryPath),
      "../../helpers/momo-native-control",
    );
  }
  const plugin = utilityProcess.fork(entryPath, [], {
    serviceName: "momo Plugin Host",
    stdio: "ignore",
    env,
  });
  let stopping = false;
  let exited = false;
  const finished = new Promise<void>((resolve) => {
    plugin.once("exit", () => {
      exited = true;
      resolve();
      if (!stopping) onFailure();
    });
  });
  const { port1, port2 } = new MessageChannelMain();
  try {
    plugin.postMessage({ type: "bind" }, [port1]);
  } catch (error) {
    stopping = true;
    port1.close();
    port2.close();
    plugin.kill();
    throw error;
  }
  function stop(): Promise<void> {
    if (stopping || exited) return finished;
    stopping = true;
    // Plugins receive a bounded grace period to retire active native runtimes and MCP children.
    const timer = setTimeout(() => {
      if (!exited) plugin.kill();
    }, 6500);
    try {
      plugin.postMessage({ type: "stop" });
    } catch {
      if (!exited) plugin.kill();
    }
    return finished.finally(() => clearTimeout(timer));
  }
  return { port: port2, stop };
}
