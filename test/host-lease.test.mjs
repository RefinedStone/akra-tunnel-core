import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const chatUrl = new URL("../chat.mjs", import.meta.url).href;
const worker = [
  'const { acquireHostLease, ChatSessionService } = await import(process.argv[1]);',
  'const home = process.argv[2];',
  'let lease, service, pageCalls = 0, clicks = 0, url = "about:blank";',
  'const page = {',
  '  url: () => url, load: async value => { url = value; }, focus() {}, insertText() {},',
  '  async evaluate(_fn, args) {',
  '    if (args.action === "focus") return { ready: true };',
  '    if (args.action === "send") { clicks++; return { clicked: true }; }',
  '    return { phase: "complete", markerObserved: true, result: "synthetic answer" };',
  '  }',
  '};',
  'const request = { requestId: "process-fixture", session: { mode: "new" }, instruction: "synthetic fixture", maxResumes: 0 };',
  'process.on("message", async ({ id, action }) => {',
  '  try {',
  '    let result;',
  '    if (action === "acquire") {',
  '      lease = await acquireHostLease(home);',
  '      service = new ChatSessionService({ home, lease, settleMs: 0, readinessMs: 0, pageFor() { pageCalls++; return page; } });',
  '      result = { host: !!lease };',
  '    } else if (action === "finish") {',
  '      await service.submit(request); await service.observe(request.requestId);',
  '      result = { result: await service.readResult(request.requestId), clicks, pageCalls };',
  '    } else if (action === "read") {',
  '      const observation = await service.observe(request.requestId);',
  '      result = { status: service.status(), observation, result: await service.readResult(request.requestId), clicks, pageCalls };',
  '    } else if (action === "mutate") {',
  '      const errors = [];',
  '      for (const run of [() => service.submit(request), () => service.stop(request.requestId)]) {',
  '        try { await run(); errors.push(null); } catch (error) { errors.push(error.message); }',
  '      }',
  '      result = { errors, clicks, pageCalls };',
  '    } else if (action === "release") { await lease?.release(); result = true; }',
  '    process.send({ id, result });',
  '  } catch (error) { process.send({ id, error: error.stack }); }',
  '});',
  'process.send({ ready: true });',
].join("\n");

async function startWorker(t, home) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", worker, chatUrl, home], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let stderr = "", next = 0;
  child.stderr.on("data", data => { stderr += data; });
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {
    child.on("message", message => {
      if (message.ready) resolve();
      const task = pending.get(message.id);
      if (!task) return;
      pending.delete(message.id);
      message.error ? task.reject(new Error(message.error)) : task.resolve(message.result);
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      const error = new Error("worker exited: " + code + "/" + signal + " " + stderr);
      reject(error);
      for (const task of pending.values()) task.reject(error);
      pending.clear();
    });
  });
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  };
  t.after(kill);
  await ready;
  return {
    kill,
    call(action) {
      return new Promise((resolve, reject) => {
        const id = ++next;
        pending.set(id, { resolve, reject });
        child.send({ id, action }, error => {
          if (error) { pending.delete(id); reject(error); }
        });
      });
    },
  };
}

test("separate frontend processes elect one host, share read-only results and recover a killed owner", { timeout: 30_000 }, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-lease-process-"));
  // Nested scope closes child processes before removing their shared home.
  try {
    await t.test("ownership, snapshot and takeover", async t => {
      const workers = await Promise.all([startWorker(t, home), startWorker(t, home)]);
      const claims = await Promise.all(workers.map(worker => worker.call("acquire")));
      assert.equal(claims.filter(claim => claim.host).length, 1);
      const owner = workers[claims.findIndex(claim => claim.host)];
      const busy = workers[claims.findIndex(claim => !claim.host)];
      assert.deepEqual(await owner.call("finish"), { result: "synthetic answer", clicks: 1, pageCalls: 2 });
      const records = await readdir(path.join(home, "chat-jobs-v1"));
      const file = path.join(home, "chat-jobs-v1", records.find(name => name.endsWith(".json")));
      const before = await readFile(file, "utf8");
      const snapshot = await busy.call("read");
      assert.deepEqual(snapshot.status, { host: false, reason: "chat_host_busy" });
      assert.equal(snapshot.observation.phase, "complete");
      assert.equal(snapshot.result, "synthetic answer");
      assert.equal(snapshot.pageCalls, 0);
      assert.equal(snapshot.clicks, 0);
      assert.deepEqual(await busy.call("mutate"), { errors: ["CHAT_HOST_BUSY", "CHAT_HOST_BUSY"], clicks: 0, pageCalls: 0 });
      assert.equal(await readFile(file, "utf8"), before);
      await owner.kill();
      const successors = await Promise.all([startWorker(t, home), startWorker(t, home)]);
      const recovered = await Promise.all(successors.map(worker => worker.call("acquire")));
      assert.equal(recovered.filter(claim => claim.host).length, 1);
      const successor = successors[recovered.findIndex(claim => claim.host)];
      const restored = await successor.call("read");
      assert.equal(restored.status.host, true);
      assert.equal(restored.result, "synthetic answer");
      assert.equal(restored.pageCalls, 0);
      assert.equal(restored.clicks, 0);
      await successor.call("release");
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
