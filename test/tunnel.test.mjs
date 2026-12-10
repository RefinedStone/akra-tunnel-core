import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  installedCoreContractSha256, resolveTunnelClientState, resolveTunnelHome, TUNNEL_RUNTIME_SCHEMA_VERSION, TunnelRuntimeService,
} from "akra-tunnel-core/tunnel";

test("keep the default alias registry and isolate each explicitly selected Tunnel home", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "akra-tunnel-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaultHome = resolveTunnelHome({}, root);
  await mkdir(defaultHome, { recursive: true });
  const alias = join(root, "same-home");
  await symlink(defaultHome, alias, process.platform === "win32" ? "junction" : "dir");
  const first = join(await realpath(root), "first");
  const second = join(await realpath(root), "second");
  const existing = join(root, "existing");
  const env = { AKRA_TUNNEL_HOME: alias, TUNNEL_CLIENT_STATE_DIR: existing };
  assert.equal(resolveTunnelHome(env, root), alias);
  assert.deepEqual(resolveTunnelClientState(defaultHome, {}, root), { isolated: false, directory: undefined });
  assert.deepEqual(resolveTunnelClientState(alias, env, root), { isolated: false, directory: existing });
  assert.deepEqual(resolveTunnelClientState(first, env, root), { isolated: true, directory: join(first, "client-state") });
  assert.deepEqual(resolveTunnelClientState(second, env, root), { isolated: true, directory: join(second, "client-state") });
});

test("reads the manifest and verifies declared artifacts without executing them", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "akra-runtime-status-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const manifestPath = join(home, "manifest.json");
  const entry = join(home, "entry.mjs");
  const source = 'throw new Error("must not execute");\n';
  const entrySha256 = createHash("sha256").update(source).digest("hex");
  const artifacts = { entrySha256: entry };
  const service = new TunnelRuntimeService({ manifestPath, schemaVersion: 23, artifacts });
  const expectState = async (state) => assert.deepEqual(await service.getStatus(), { state });

  await expectState("missing");
  await writeFile(manifestPath, "{");
  await expectState("invalid");
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 22, entrySha256 }));
  await writeFile(entry, source);
  await expectState("invalid");
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 23 }));
  await expectState("invalid");
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 23, entrySha256 }));
  const compatible = new TunnelRuntimeService({ manifestPath, artifacts });
  assert.equal((await compatible.getStatus()).state, "ready");
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: TUNNEL_RUNTIME_SCHEMA_VERSION, entrySha256 }));
  assert.equal((await compatible.getStatus()).state, "ready");
  await expectState("invalid");
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 22, entrySha256 }));
  assert.equal((await compatible.getStatus()).state, "ready");
  await expectState("invalid");
  for (const schemaVersion of [21, TUNNEL_RUNTIME_SCHEMA_VERSION + 1, undefined, "23"]) {
    await writeFile(manifestPath, JSON.stringify({ schemaVersion, entrySha256 }));
    assert.equal((await compatible.getStatus()).state, "invalid");
  }
  await writeFile(manifestPath, JSON.stringify({ schemaVersion: 23, entrySha256 }));
  delete artifacts.entrySha256;
  await expectState("ready");
  await writeFile(entry, "corrupt");
  await expectState("invalid");
  await rm(entry);
  await expectState("invalid");
});

test("installed readers verify local core dependencies starting with schema 24", async t => {
  const root = await mkdtemp(join(tmpdir(), "core-reader-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const manifestPath = join(root, "manifest.json");
  const entry = join(root, "entry.js");
  const entrySha256 = createHash("sha256").update("fixture").digest("hex");
  await writeFile(entry, "fixture");
  const reader = new TunnelRuntimeService({ manifestPath, artifacts: { entrySha256: entry }, verifyInstalledCore: true });
  const save = (schemaVersion, fields = {}) => writeFile(manifestPath, JSON.stringify({ schemaVersion, entrySha256, ...fields }));
  for (const legacy of [22, 23]) {
    await save(legacy);
    assert.equal((await reader.getStatus()).state, "ready");
  }
  await save(24);
  assert.equal((await reader.getStatus()).state, "invalid");
  const pkg = join(root, "node_modules", "akra-tunnel-core");
  await mkdir(pkg, { recursive: true });
  for (const file of ["package.json", "protocol.mjs", "activity.mjs"]) {
    await cp(new URL("../" + file, import.meta.url), join(pkg, file));
  }
  assert.equal((await reader.getStatus()).state, "invalid");
  await cp(new URL("../legacy/engine", import.meta.url), join(pkg, "legacy", "engine"), { recursive: true });
  assert.equal((await reader.getStatus()).state, "ready");
  await save(24, { coreContractSha256: await installedCoreContractSha256(root) });
  assert.equal((await reader.getStatus()).state, "ready");
  await writeFile(join(pkg, "legacy", "engine", "continuation-runner.mjs"), "// changed runner");
  assert.equal((await reader.getStatus()).state, "invalid");
  await cp(new URL("../legacy/engine/continuation-runner.mjs", import.meta.url), join(pkg, "legacy", "engine", "continuation-runner.mjs"));
  assert.equal((await reader.getStatus()).state, "ready");
  await writeFile(join(pkg, "activity.mjs"), "// different build");
  assert.equal((await reader.getStatus()).state, "invalid");
});
