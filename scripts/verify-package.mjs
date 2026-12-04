import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const npm = process.env.npm_execpath;
assert(npm, "Run this check with npm run verify:package so the active npm CLI is used.");
const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const temp = await mkdtemp(path.join(os.tmpdir(), "akra-core-package-"));
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 120_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
try {
  const packed = JSON.parse(run(process.execPath, [npm, "pack", "--ignore-scripts", "--json", "--pack-destination", temp], root))[0];
  assert(packed.files.some(file => file.path === "LICENSE"));
  assert(packed.files.some(file => file.path === "THIRD_PARTY_NOTICES.md"));
  for (const file of packed.files) {
    assert(!/^(?:test|type-tests|scripts|node_modules|\.git)\//.test(file.path), "development file in package: " + file.path);
    assert(!/\.(?:log|env)$/.test(file.path), "private artifact in package: " + file.path);
  }
  const consumer = path.join(temp, "consumer");
  await mkdir(consumer);
  await writeFile(path.join(consumer, "package.json"), JSON.stringify({ name: "synthetic-core-consumer", version: "1.0.0", private: true, type: "module" }));
  run(process.execPath, [npm, "install", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", "--package-lock=false", path.join(temp, packed.filename)], consumer);
  const entries = Object.keys(pkg.exports).map(key => pkg.name + key.slice(1));
  const runtime = [
    'import assert from "node:assert/strict";',
    "const entries = " + JSON.stringify(entries) + ";",
    'for (const entry of entries) assert(Object.keys(await import(entry)).length > 0, entry);',
    'const { ChatSessionService, acquireHostLease } = await import("akra-tunnel-core/chat");',
    'assert.equal(typeof ChatSessionService, "function"); assert.equal(typeof acquireHostLease, "function");',
    'console.log("Installed runtime exports: " + entries.length);',
  ].join("\n");
  process.stdout.write(run(process.execPath, ["--input-type=module", "--eval", runtime], consumer));
  const tree = JSON.parse(run(process.execPath, [npm, "ls", "--omit=dev", "--all", "--json"], consumer));
  const forbidden = new Set(["electron", "sharp", "playwright", "playwright-core"]);
  function checkDependencies(node) {
    for (const [name, dependency] of Object.entries(node.dependencies ?? {})) {
      assert(!forbidden.has(name), "forbidden runtime dependency: " + name);
      checkDependencies(dependency);
    }
  }
  checkDependencies(tree);
  const typed = Object.entries(pkg.exports).filter(([, value]) => typeof value === "object" && value.types)
    .map(([key], index) => "import * as entry" + index + " from " + JSON.stringify(pkg.name + key.slice(1)) + "; void entry" + index + ";");
  await writeFile(path.join(consumer, "consumer.mts"), typed.join("\n") + "\n");
  run(process.execPath, [require.resolve("typescript/bin/tsc"), "--strict", "--noEmit", "--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext", "consumer.mts"], consumer);
  console.log("Clean tarball install, runtime imports, public declarations and dependency boundaries passed.");
} finally {
  await rm(temp, { recursive: true, force: true });
}
