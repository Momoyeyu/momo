import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A read-only window onto the live profile. Never hold it across a directory swap.
 * WAL data_version changes when another connection commits, including display ACKs. */
export class ProfileReader {
  private db?: DatabaseSync;
  private version?: number;
  private restoring = false;

  constructor(private readonly directory: string) {}

  suspend() {
    this.restoring = true;
    this.close();
  }
  resume() {
    this.restoring = false;
  }
  get available() {
    return !this.restoring;
  }

  snapshot() {
    if (this.restoring) throw Error("Profile restore in progress");
    if (!this.db) {
      const db = new DatabaseSync(join(this.directory, "momo.db"), {
        readOnly: true,
      });
      try {
        db.exec(
          "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=20",
        );
        this.db = db;
      } catch (error) {
        db.close();
        throw error;
      }
    }
    const revision = Number(
      this.db.prepare("PRAGMA data_version").get()!.data_version,
    );
    const changed = revision !== this.version;
    this.version = revision;
    return { db: this.db, changed };
  }
  close() {
    this.db?.close();
    this.db = undefined;
    this.version = undefined;
  }
}
