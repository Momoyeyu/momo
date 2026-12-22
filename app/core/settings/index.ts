/** The application core is the only owner of the settings database. */
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { isPortrait } from "../../contracts/portraits.ts";
import type {
  SettingsChanged,
  SettingsPatch,
  SettingsSnapshot,
} from "../../contracts/settings";

import {
  isDocument,
  object,
  profile,
  project,
  type SettingsDocument as Document,
} from "./projection.ts";

export interface SettingsView extends SettingsChanged {
  readonly body: Uint8Array;
}

function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw Error("Invalid settings revision");
  }
  return value;
}

function generalChanges(value: unknown) {
  const changes = object(value);
  for (const [key, setting] of Object.entries(changes)) {
    if (
      [
        "voiceVolume",
        "musicVolume",
        "sfxVolume",
        "dialogOpacity",
        "textSpeed",
        "sentenceSpeed",
      ].includes(key)
    ) {
      if (
        typeof setting !== "number" ||
        !Number.isInteger(setting) ||
        setting < 0 ||
        setting > 100
      ) {
        throw Error("Invalid percentage");
      }
    } else if (key === "lang" || key === "chatLang") {
      if (
        typeof setting !== "string" ||
        (!(key === "chatLang" && setting === "auto") &&
          !["zh", "ja", "en"].includes(setting))
      ) {
        throw Error("Invalid language");
      }
    } else if (
      ["voiceMuted", "musicMuted", "sfxMuted", "asrCorrection"].includes(key) &&
      typeof setting !== "boolean"
    ) {
      throw Error("Invalid boolean setting");
    }
  }
  return changes;
}

function applyPatch(current: Document | null, patch: SettingsPatch): Document {
  const next = { ...current };
  const settings = { ...object(next.settings ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    switch (key) {
      case "general":
        settings.general = {
          ...object(settings.general ?? {}),
          ...generalChanges(value),
        };
        break;
      case "llm":
      case "tts":
        settings[key] = object(value);
        break;
      case "extensions":
        if (!Array.isArray(value))
          throw Error("Expected a settings collection");
        settings.extensions = value;
        break;
      case "avatarId":
        if (!isPortrait(value)) throw Error("Invalid avatar ID");
        next.avatarId = value;
        break;
      default:
        throw Error("Unknown settings field");
    }
  }
  next.settings = settings;
  return next;
}

export class SettingsService {
  private db?: DatabaseSync;
  private current?: SettingsSnapshot;
  private defaults?: Document;
  private published?: SettingsView;
  private publishedLocale?: string;
  private restoring = false;
  private lastRevision = -1;

  constructor(
    private readonly dataDir: string,
    private readonly onChanged: (event: SettingsChanged) => void,
  ) {}

  /** Internal RPC from an admitted local operation. These commands are private to the worker. */
  handle(method: string, payload: unknown) {
    const request = object(payload);
    switch (method) {
      case "settings.open":
        if (request.defaults !== undefined)
          this.defaults = object(request.defaults);
        if (!("legacy" in request)) return this.load() ?? { needsLegacy: true };
        return this.open(
          request.legacy === null ? null : object(request.legacy),
        );
      case "settings.commit":
        return this.commit(
          revision(request.baseRevision),
          object(request.state),
        );
      case "settings.patch":
        return this.patch(
          revision(request.baseRevision),
          object(request.patch),
        );
      case "settings.beginRestore":
        if (this.restoring)
          throw Error("Profile replacement already in progress");
        this.restoring = true;
        return {};
      case "settings.restoreStatus":
        return {
          restoring: this.restoring,
          revision: this.published?.revision,
        };
      case "settings.finishRestore": {
        const current = this.snapshot();
        if (revision(request.revision) !== current.revision)
          throw Error("Stale profile replacement");
        if (current.revision !== this.published?.revision)
          this.publish(current, true);
        this.restoring = false;
        return {};
      }
      case "settings.close":
        this.close();
        return {};
      default:
        throw Error("Unknown settings command");
    }
  }

  /** Immutable across reads. A restore leaves the previous view visible until it settles. */
  view(): SettingsView | undefined {
    return this.published;
  }

  get locale() {
    return this.publishedLocale;
  }

  open(legacy: Document | null): SettingsSnapshot {
    return this.load(legacy)!;
  }

  /** A separate file avoids waiting for a legacy transaction on momo.db while it calls us. */
  private load(legacy?: Document | null): SettingsSnapshot | undefined {
    if (this.current) return this.current;
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const filename = join(this.dataDir, "settings.sqlite");
    const db = new DatabaseSync(filename);
    try {
      if (process.platform !== "win32") chmodSync(filename, 0o600);
      db.exec(`
        PRAGMA busy_timeout=3000;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS settings (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1),
          revision INTEGER NOT NULL,
          document TEXT NOT NULL CHECK(json_valid(document))
        );
      `);
      this.db = db;
      let snapshot = this.readRow();
      if (!snapshot && legacy === undefined) {
        // Request legacy data only if the first transaction has never committed.
        this.close();
        return undefined;
      }
      const next = revision(this.lastRevision + 1);
      if (!snapshot) {
        const state = legacy == null ? null : profile(legacy);
        db.prepare(
          "INSERT INTO settings(singleton,revision,document) VALUES(1,?,?)",
        ).run(next, JSON.stringify(state));
        snapshot = { revision: next, state };
      } else if (snapshot.revision < next) {
        // Imported profiles and rollbacks must keep increasing this session's cursor.
        db.prepare("UPDATE settings SET revision=? WHERE singleton=1").run(
          next,
        );
        snapshot = { ...snapshot, revision: next };
      }
      this.accept(snapshot, this.lastRevision >= 0);
      return snapshot;
    } catch (error) {
      this.close();
      if (db.isOpen) db.close();
      throw error;
    }
  }

  patch(baseRevision: number, patch: SettingsPatch): SettingsSnapshot {
    const current = this.snapshot();
    if (current.revision !== baseRevision)
      return { ...current, conflict: true };
    return this.commit(baseRevision, applyPatch(current.state, patch));
  }

  close() {
    this.db?.close();
    this.db = undefined;
    this.current = undefined;
    if (!this.restoring) {
      this.published = undefined;
      this.publishedLocale = undefined;
    }
  }

  private readRow(): SettingsSnapshot | undefined {
    const row = this.db
      ?.prepare("SELECT revision, document FROM settings WHERE singleton=1")
      .get();
    if (!row) return undefined;
    const body = JSON.parse(String(row.document));
    return {
      revision: revision(row.revision),
      state: body === null ? null : profile(object(body)),
    };
  }

  private snapshot(): SettingsSnapshot {
    if (!this.current) throw Error("Settings database is not open");
    return this.current;
  }

  private commit(base: number, state: Document): SettingsSnapshot {
    const current = this.snapshot();
    if (current.revision !== base) return { ...current, conflict: true };
    if (
      "avatars" in state ||
      ("avatarId" in state && !isPortrait(state.avatarId))
    )
      throw Error("Invalid character selection");
    if (isDeepStrictEqual(current.state, state)) return current;
    const next = { revision: revision(base + 1), state };
    const saved = this.db!.prepare(
      `
      UPDATE settings SET revision=?, document=? WHERE singleton=1 AND revision=?
    `,
    ).run(next.revision, JSON.stringify(state), base);
    if (!saved.changes) {
      const actual = this.readRow();
      if (!actual) throw Error("Missing settings record");
      this.accept(actual, true);
      return { ...actual, conflict: true };
    }
    this.accept(next, true);
    return next;
  }

  private accept(snapshot: SettingsSnapshot, changed: boolean) {
    this.current = snapshot;
    this.lastRevision = snapshot.revision;
    if (!this.restoring) this.publish(snapshot, changed);
  }

  private publish({ state, revision }: SettingsSnapshot, changed: boolean) {
    const publicState = this.defaults
      ? project(state, this.defaults)
      : (state ?? {});
    const general = isDocument(publicState.settings)
      ? publicState.settings.general
      : undefined;
    const lang = isDocument(general) ? general.lang : undefined;
    this.publishedLocale = typeof lang === "string" ? lang : undefined;
    // Use an isolated buffer: a pooled Node Buffer may expose unrelated bytes to the renderer.
    this.published = {
      revision,
      body: new TextEncoder().encode(JSON.stringify(publicState)),
    };
    if (!changed) return;
    try {
      this.onChanged({ revision });
    } catch {
      // The transaction committed. A reconnect will observe the durable revision.
    }
  }
}
