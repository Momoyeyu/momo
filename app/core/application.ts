import { MemoryLibrary } from "./memory/index.ts";
import type { Command } from "../contracts/commands";
import { SessionManager } from "./session/index.ts";
import { SettingsService } from "./settings/index.ts";
import type { SettingsChanged } from "../contracts/settings";

interface Domain {
  handle(method: string, payload: unknown): object;
  close?(): void;
}

interface Dependencies {
  dataDir: string;
  settingsChanged(event: SettingsChanged): void;
  localeChanged(lang: string): void;
}

/** Only the worker's private callback pipe can invoke these operations.
 * A domain validates its own payload. A handler cannot reach another domain's internals. */
export function createApplication({
  dataDir,
  settingsChanged,
  localeChanged,
}: Dependencies) {
  const settings = new SettingsService(dataDir, settingsChanged);
  const memory = new MemoryLibrary(dataDir);
  function read(command: Command) {
    switch (command) {
      case "settings.read": {
        const snapshot = settings.view();
        if (!snapshot) return;
        return {
          status: 200,
          body: snapshot.body,
          headers: { "x-momo-settings-revision": String(snapshot.revision) },
        };
      }
      case "memory.list":
        return memory.ownerView();
      default:
        return;
    }
  }
  const domains = new Map<string, Domain>([
    ["settings", settings],
    ["session", new SessionManager()],
  ]);

  let previousLocale: string | undefined;
  function call(method: string, payload: unknown) {
    const name = method.split(".", 1)[0];
    const domain = domains.get(name);
    if (!domain) throw Error("Unknown application domain");
    const result = domain.handle(method, payload);
    if (method === "settings.beginRestore") memory.suspend();
    if (method === "settings.finishRestore") memory.resume();
    if (domain === settings) {
      const lang = settings.locale;
      if (
        lang !== previousLocale &&
        (lang === "zh" || lang === "en" || lang === "ja")
      ) {
        previousLocale = lang;
        localeChanged(lang);
      }
    }
    return result;
  }

  return {
    call,
    read,
    close() {
      memory.close();
      for (const domain of domains.values()) domain.close?.();
      domains.clear();
    },
  };
}
