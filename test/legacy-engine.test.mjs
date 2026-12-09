import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createContinuationHost } from "../legacy/index.mjs";
import { ContinuationEnrollment, ContinuationStore, checkContinuation, startWatchSchema } from "../legacy/engine/index.mjs";

const chatUrl = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const failure = extra => ({ chatUrl, turnId: "synthetic-turn", phase: "failed", composerEmpty: true, attachments: false, account: null, reason: "failed", ...extra });
const input = extra => startWatchSchema.parse({ chatUrl, task: "synthetic task", mode: "browser_auto", includeCurrentFailure: true, ...extra });

async function temporary(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-engine-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test("shared runner persists uncertain transmission and never replays after restart", async t => {
  const home = await temporary(t);
  let now = 100_000, sends = 0;
  let store = new ContinuationStore(home, () => now);
  await store.load();
  const watch = await store.start(input());
  await store.observe(watch.id, failure()); now += 10_000;
  const browser = { observe: async () => failure(), send: async () => { sends++; throw new Error("SYNTHETIC_LOST_RECEIPT"); } };
  await checkContinuation(store, browser, watch.id);
  assert.equal(sends, 1);
  assert.equal(store.status(watch.id).attempts[0].status, "send_uncertain");
  const saved = JSON.parse(await readFile(path.join(home, "watches.json"), "utf8"));
  assert.equal(saved[0].task, "synthetic task");
  store = new ContinuationStore(home, () => now); await store.load();
  now += 10_000; await checkContinuation(store, browser, watch.id);
  assert.equal(sends, 1);
});

test("shared runner leaves changed targets and drafts unsent", async t => {
  for (const extra of [{ composerEmpty: false }, { chatUrl: chatUrl.replace(/1$/, "2") }]) {
    const home = await temporary(t);
    let now = 100_000, sends = 0;
    const store = new ContinuationStore(home, () => now); await store.load();
    const watch = await store.start(input());
    const browser = { observe: async () => failure(extra), send: async () => { sends++; } };
    await checkContinuation(store, browser, watch.id); now += 10_000;
    await checkContinuation(store, browser, watch.id);
    assert.equal(sends, 0);
  }
});

test("shared engine blocks enrollment and previously enrolled sends for Akra-owned chats", async t => {
  const home = await temporary(t);
  let now = 100_000;
  let sends = 0;
  const store = new ContinuationStore(home, () => now);
  await store.load();
  const enrollment = new ContinuationEnrollment(home, () => now);
  await enrollment.load();
  await enrollment.configure({ enabled: true, plugins: [{ name: "fixture", appId: "asdk_app_fixture" }] });
  const managed = failure({ reason: "akra_managed_chat", latestUserText: "ordinary follow-up", tunnelUsed: true });
  assert.equal((await enrollment.consider(store, managed)).reason, "akra_managed_chat");
  assert.equal(store.list().length, 0);
  const reloaded = new ContinuationEnrollment(home, () => now);
  await reloaded.load();
  assert.equal(reloaded.status().decisions[0].reason, "akra_managed_chat");

  const watch = await store.start(input());
  await store.observe(watch.id, failure());
  now += 10_000;
  const samples = [failure(), managed];
  const browser = { observe: async () => samples.shift(), send: async () => { sends++; } };
  assert.equal((await checkContinuation(store, browser, watch.id)).reason, "akra_managed_chat");
  await assert.rejects(store.claim(watch.id, "widget"), /akra_managed_chat/i);
  assert.equal(sends, 0);
  assert.equal(store.status(watch.id).attempts.length, 0);
});

async function request(home, action, args = {}) {
  const descriptor = JSON.parse(await readFile(path.join(home, "continuation", "browser.json"), "utf8"));
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(descriptor.socketPath);
    socket.setEncoding("utf8"); socket.setTimeout(5000, () => socket.destroy(new Error("FIXTURE_BROKER_TIMEOUT")));
    let response = "";
    socket.on("error", reject);
    socket.on("connect", () => socket.write(JSON.stringify({ id: "fixture", token: descriptor.token, action, args }) + "\n"));
    socket.on("data", chunk => { response += chunk; });
    socket.on("end", () => { try { resolve(JSON.parse(response)); } catch (error) { reject(error); } });
  });
}

test("default core host serves a busy frontend through the owner broker and reopens stored records", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-host-"));
  const hosts = [];
  t.after(async () => { for (const host of hosts) await host.stop(); await rm(home, { recursive: true, force: true }); });
  let views = 0, classifierCalls = 0;
  const frontend = {
    newView() { views++; throw new Error("FIXTURE_PAGE_NOT_REQUESTED"); },
    isShown: () => false, start() {}, stop() {}, showView() {}, parkView() {}, closeView() {},
  };
  const options = { home, frontend, usedTunnelApp: () => { classifierCalls++; return false; } };
  const owner = createContinuationHost(options);
  const busy = createContinuationHost(options);
  hosts.push(owner, busy);
  assert.deepEqual(await owner.start(), { host: true });
  assert.deepEqual(await busy.start(), { host: false, reason: "chat_host_busy" });
  const created = await request(home, "start", input({ mode: "observe" }));
  assert.equal(created.ok, true);
  const id = created.result.id;
  assert.equal((await request(home, "list")).result[0].id, id);
  assert.equal((await request(home, "call_observed", { chatTag: "000000000001" })).ok, true);
  assert.equal((await request(home, "status", { watchId: id })).result.id, id);
  await busy.stop();
  assert.equal((await request(home, "list")).result[0].id, id);
  await request(home, "checkpoint", { watchId: id, checkpoint: { stage: "waiting_process", summary: "synthetic wait", nextAction: "" } });
  await owner.stop();
  const replacement = createContinuationHost(options);
  hosts.push(replacement);
  assert.deepEqual(await replacement.start(), { host: true });
  assert.equal((await request(home, "status", { watchId: id })).result.checkpoint.stage, "waiting_process");
  assert.equal(classifierCalls, 0);
  assert.equal(views, 0);
});

test("terminal observations require the expected account before updating a pending marker or completing", async t => {
  for (const pending of [false, true]) {
    for (const account of [null, "other@example.invalid"]) {
      const home = await temporary(t);
      let now = 100_000;
      let store = new ContinuationStore(home, () => now); await store.load();
      const expectedAccount = "fixture@example.invalid";
      const watch = await store.start(input({ expectedAccount }));
      let marker;
      if (pending) {
        await store.observe(watch.id, failure({ account: expectedAccount })); now += 10_000;
        await store.observe(watch.id, failure({ account: expectedAccount }));
        marker = (await store.claim(watch.id, "browser")).attempt.marker;
      }
      const complete = failure({ phase: "complete", account, ...(marker ? { latestUserText: marker, assistantProgress: true } : {}) });
      const rejected = await store.observe(watch.id, complete);
      assert.equal(rejected.enabled, true);
      assert.equal(rejected.checkpoint.stage, "active");
      assert.equal(rejected.reason, "account_unconfirmed");
      if (pending) assert.equal(rejected.attempts[0].status, "sending");
      store = new ContinuationStore(home, () => now); await store.load();
      const accepted = await store.observe(watch.id, { ...complete, account: expectedAccount });
      assert.equal(accepted.enabled, false);
      assert.equal(accepted.checkpoint.stage, "complete");
    }
  }
});
