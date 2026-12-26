// The driver's only transport is the packaged WebView. Seed faults before
// launch, then exercise repair, activation and removal through the public API.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const broken = '{"manifest":';
const record = (profile) =>
  path.join(profile, "data/mods/installed/momo.qq.json");
const sample = new URL(
  "../../docs/examples/evening-chimes.momomod",
  import.meta.url,
);

export async function damageQQIndex(profile) {
  const file = record(profile);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, broken, { flag: "wx", mode: 0o600 });
}

async function install(api, bytes, name) {
  const form = new FormData();
  form.set("file", new Blob([bytes]), name);
  return api("/api/mods", { method: "POST", body: form });
}

async function verifyAsset(api, url) {
  const response = await api(url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^audio\/wav/);
  // From the checked-in sample manifest. A text round trip is lossy here.
  assert.equal(
    createHash("sha256")
      .update(new Uint8Array(await response.arrayBuffer()))
      .digest("hex"),
    "c428cfa039887c0d2686829d1a54f7bb3f667cd0d85022b941cd34f2178f3df5",
  );
}

async function verifyPolicy(api) {
  const { accounts } = await (await api("/api/social/accounts")).json();
  const qq = accounts.find((a) => a.provider === "qq");
  assert.equal(qq.enabled, false);
  assert.equal(qq.ownerOnly, false);
  assert.equal(qq.allowlistEnabled, true);
  assert.deepEqual(
    qq.allowlist.map((row) => row.peerId),
    ["20002"],
  );
  assert.deepEqual(
    qq.groupAllowlist.map((row) => row.peerId),
    ["30003"],
  );
  assert.equal(qq.permissions.groups, true);
  assert.equal(qq.permissions.groupProactiveReply, false);
  const runtime = await api("/api/social/accounts/qq/runtime");
  assert.equal(runtime.status, 200);
  assert.equal((await runtime.json()).running, false);
}

export async function verifySignedMods(
  api,
  profile,
  modDirectory,
  candidateVersions,
) {
  const bad = await install(api, Uint8Array.of(2, 4, 6), "momo.qq.momomod");
  assert.equal(bad.status, 400);
  assert.equal(await readFile(record(profile), "utf8"), broken);
  const imported = await install(api, await readFile(sample), "音乐.momomod");
  assert.equal(imported.status, 200);
  const content = await imported.json();
  const asset = content.resources[0].url;
  assert.equal((await api(asset)).status, 404);
  const change = await api("/api/mods/" + content.id, {
    method: "PATCH",
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(change.status, 200);
  await verifyAsset(api, asset);
  assert.deepEqual((await (await api("/api/mods")).json()).unavailable, [
    "momo.qq",
  ]);
  console.log("PASS bad import preserves damaged index and working content");
  const testedMods = {};
  const { mods: catalog } = await (await api("/api/mods/official")).json();
  for (const [id, candidate] of Object.entries(candidateVersions)) {
    const item = catalog.find((mod) => mod.id === id);
    assert.match(item?.version ?? "", /^\d+\.\d+\.\d+$/);
    const version = candidate ?? item.version;
    const filename = id + "-" + version + ".momomod";
    const installed = await install(
      api,
      await readFile(path.join(modDirectory, filename)),
      filename,
    );
    assert.equal(installed.status, 200);
    const record = await installed.json();
    assert.equal(record.enabled, false);
    assert.equal(record.id, id);
    assert.equal(record.version, version);
    const activationStart = performance.now();
    const activated = await api("/api/mods/" + id, {
      method: "PATCH",
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(activated.status, 200, id);
    const enabled = await activated.json();
    assert.equal(enabled.id, id);
    assert.equal(enabled.enabled, true, id);
    assert.equal(enabled.version, version);
    testedMods[id] = version;
    console.log(
      "PASS enabled",
      id,
      version,
      Math.round(performance.now() - activationStart),
      "ms",
    );
  }
  // Exercise the real policy store in this disposable profile, without
  // signing in or starting the QQ engine.
  const { accounts } = await (await api("/api/social/accounts")).json();
  const qq = accounts.find((account) => account.provider === "qq");
  assert.equal(qq.enabled, false);
  assert.equal(qq.ownerOnly, true);
  assert.equal(qq.permissions.groups, false);
  const policy = await api("/api/social/accounts/qq", {
    method: "PUT",
    body: JSON.stringify({
      ownerOnly: false,
      allowlistEnabled: true,
      allowlist: [{ peerId: "20002" }],
      groupAllowlist: [{ peerId: "30003" }],
      permissions: { groups: true, groupProactiveReply: false },
    }),
  });
  assert.equal(policy.status, 200);
  await verifyPolicy(api);
  console.log(
    "PASS repaired QQ defaults, people, allowed groups and mentions only",
  );
  return testedMods;
}

export async function verifyRestoredMods(api, testedMods) {
  const catalog = await (await api("/api/mods")).json();
  assert.equal(catalog.unavailable, undefined);
  const content = catalog.mods.find((m) => m.kind === "content");
  assert.ok(content?.enabled);
  const asset = content.resources[0].url;
  await verifyAsset(api, asset);
  for (const [id, version] of Object.entries(testedMods)) {
    const mod = catalog.mods.find((m) => m.id === id);
    assert.ok(mod?.enabled, id);
    assert.equal(mod.version, version);
    assert.equal(mod.runtimeError, null);
  }
  await verifyPolicy(api);
  assert.equal(
    (await api("/api/mods/" + content.id, { method: "DELETE" })).status,
    200,
  );
  assert.equal((await api(asset)).status, 404);
  assert.equal(
    (await api("/api/mods/momo.qq", { method: "DELETE" })).status,
    200,
  );
  const retained = await (await api("/api/mods")).json();
  assert.deepEqual(
    retained.mods.map((mod) => [mod.id, mod.enabled]),
    [["momo.minecraft", true]],
  );
  assert.equal(
    (await api("/api/mods/momo.minecraft", { method: "DELETE" })).status,
    200,
  );
  assert.deepEqual(await (await api("/api/mods")).json(), { mods: [] });
  console.log(
    "PASS restart, policy, content bytes, removal and stale asset rejection",
  );
}
