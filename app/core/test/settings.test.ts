import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SettingsService } from "../settings/index.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "momo-settings-"));
  const profile = join(root, "资料");
  const changes: unknown[] = [];
  const service = new SettingsService(profile, (event) => changes.push(event));
  t.after(() => {
    service.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, profile, changes, service };
}

test("a legacy profile is imported once and unrelated edits preserve unknown settings and credentials", (t) => {
  const { service, profile, changes } = setup(t);
  const legacy = {
    settings: {
      general: { lang: "zh", voiceMuted: true },
      llm: { key: "secret" },
      extensions: [{ headers: { Authorization: "token" } }],
    },
    future: { preserved: true },
  };
  const original = service.open(legacy);
  assert.deepEqual(original.state, legacy);
  assert.deepEqual(changes, []);
  const first = service.patch(original.revision, {
    general: { voiceMuted: false, musicVolume: 12 },
  });
  assert.deepEqual(first.state, {
    ...legacy,
    settings: {
      ...legacy.settings,
      general: { lang: "zh", voiceMuted: false, musicVolume: 12 },
    },
  });
  assert.deepEqual(changes, [{ revision: first.revision }]);
  service.close();
  const restarted = new SettingsService(profile, () => {});
  try {
    assert.deepEqual(restarted.open({ old: "stale legacy data" }), first);
  } finally {
    restarted.close();
  }
  const file = join(profile, "settings.sqlite");
  if (process.platform !== "win32")
    assert.equal(statSync(file).mode & 0o077, 0);
  const db = new DatabaseSync(file);
  try {
    assert.equal(db.prepare("PRAGMA quick_check").get()?.quick_check, "ok");
  } finally {
    db.close();
  }
});

test("the compare-and-swap guard rejects stale updates without a second notification", (t) => {
  const { service, changes } = setup(t);
  const initial = service.open(null);
  const changed = service.patch(initial.revision, { general: { lang: "en" } });
  const conflict = service.patch(initial.revision, { general: { lang: "ja" } });
  assert.deepEqual(conflict, { ...changed, conflict: true });
  assert.deepEqual(
    service.patch(changed.revision, { general: { lang: "en" } }),
    changed,
  );
  assert.deepEqual(changes, [{ revision: changed.revision }]);
});

test("a profile swap closes the database handle and rejects pre-restore edits", (t) => {
  const { service, profile, root } = setup(t);
  const before = service.open({ previous: 1 });
  service.close();
  renameSync(profile, join(root, "before"));
  const restored = service.open({ restored: 2 });
  assert.ok(restored.revision > before.revision);
  assert.equal(
    service.patch(before.revision, { general: { lang: "zh" } }).conflict,
    true,
  );
  service.close();
  renameSync(profile, join(root, "failed-restore"));
  renameSync(join(root, "before"), profile);
  const rolledBack = service.open(null);
  assert.deepEqual(rolledBack.state, { previous: 1 });
  assert.ok(rolledBack.revision > restored.revision);
});

test("the private command boundary validates settings and never acknowledges failed writes", (t) => {
  const { service, profile, changes } = setup(t);
  const before = service.open({ settings: { general: { musicVolume: 30 } } });
  for (const patch of [
    { general: { musicVolume: 101 } },
    { general: { lang: "invalid" } },
    { general: { musicMuted: "yes" } },
    { extensions: "ignored" },
    { illegal: 1 },
    { avatarId: "retired" },
    { avatars: [] },
    { general: null },
  ]) {
    assert.throws(() =>
      service.handle("settings.patch", {
        baseRevision: before.revision,
        patch,
      }),
    );
  }
  assert.throws(() => service.handle("settings.unknown", {}));
  const db = new DatabaseSync(join(profile, "settings.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER reject_update BEFORE UPDATE ON settings BEGIN SELECT RAISE(ABORT, 'disk full'); END;",
    );
    assert.throws(() =>
      service.patch(before.revision, { general: { musicVolume: 50 } }),
    );
    assert.deepEqual(service.open(null), before);
  } finally {
    db.close();
  }
  assert.deepEqual(changes, []);
});

test("legacy choices cannot override the built-in cast or discard unrelated profile sections", (t) => {
  const { service, changes } = setup(t);
  const unrelated = {
    settings: { llm: { key: "test" } },
    future: { value: 3 },
  };
  const old = {
    ...unrelated,
    avatarId: "old-skin",
    avatars: [{ id: "old-skin" }],
  };
  const migrated = service.open(old);
  assert.deepEqual(migrated.state, { ...unrelated, avatarId: "momo-k1" });
  assert.equal(old.avatarId, "old-skin");
  for (const state of [old, { avatarId: "missing" }, { avatars: [] }]) {
    assert.throws(() =>
      service.handle("settings.commit", {
        baseRevision: migrated.revision,
        state,
      }),
    );
  }
  assert.deepEqual(changes, []);
  assert.equal(
    service.patch(migrated.revision, { avatarId: "momo-k2" }).state?.avatarId,
    "momo-k2",
  );
});

test("an old SQLite profile keeps a saved built-in selection, never exposes its edited catalog", (t) => {
  const { service, profile, changes } = setup(t);
  service.open(null);
  service.close();
  const old = {
    avatarId: "momo-k2",
    avatars: [{ id: "momo-k2", name: "modified" }],
    unrelated: 12,
  };
  const file = join(profile, "settings.sqlite");
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE settings SET revision=17, document=?").run(
      JSON.stringify(old),
    );
    const current = service.open(null);
    assert.deepEqual(current, {
      revision: 17,
      state: { avatarId: "momo-k2", unrelated: 12 },
    });
    assert.deepEqual(
      JSON.parse(new TextDecoder().decode(service.view()?.body)),
      current.state,
    );
    assert.deepEqual(changes, [{ revision: 17 }]);
    const read = () =>
      JSON.parse(
        String(db.prepare("SELECT document FROM settings").get()?.document),
      );
    assert.deepEqual(read(), old);
    const saved = service.patch(17, { general: { lang: "en" } });
    assert.deepEqual(read(), saved.state);
    assert.equal(saved.state?.avatars, undefined);
    assert.equal(saved.state?.avatarId, "momo-k2");
  } finally {
    db.close();
  }
});

test("only a boolean enables voice correction and the preference survives restart", (t) => {
  const { service } = setup(t);
  const original = service.open({
    settings: { general: { voiceInput: true } },
  });
  assert.throws(
    () =>
      service.patch(original.revision, { general: { asrCorrection: "true" } }),
    /Invalid boolean/,
  );
  const active = service.patch(original.revision, {
    general: { asrCorrection: true },
  });
  service.close();
  assert.deepEqual(service.open(null).state, active.state);
});
