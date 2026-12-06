import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const request = { requestId: "handoff-regression", session: { mode: "new" }, instruction: "fixture", maxResumes: 0 };

async function fixture(t, { attached = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-handoff-regression-"));
  const lease = await acquireHostLease(home);
  t.after(async () => { await lease.release(); await rm(home, { recursive: true, force: true }); });
  let url = "about:blank";
  let sample = { phase: "blocked", reason: "chat_work_handoff", markerObserved: true,
    assistantProgress: true, chatUrl: conversation, handoffId: "synthetic-handoff", stay: { x: 10, y: 20 } };
  let afterClick = { phase: "unknown", markerObserved: true, chatUrl: conversation };
  let onSleep = () => {}, attachFailure = false, dispatchFailure = false, sampleFailure = false;
  const calls = [], sleeps = [];
  const clock = { at: 0, now: () => clock.at, async sleep(ms) { sleeps.push(ms); clock.at += ms; onSleep(ms); } };
  const cdp = {
    attached,
    attach(version) { calls.push("attach"); assert.equal(version, "1.3"); if (attachFailure) throw new Error("CDP_ATTACH_FAILED"); this.attached = true; },
    isAttached() { return this.attached; },
    on() {},
    async sendCommand(method, args) {
      assert.equal(this.attached, true, "the CDP session must be attached before dispatch");
      assert.equal(method, "Input.dispatchMouseEvent");
      calls.push(args.type);
      if (args.x === 1) { if (args.type === "mouseReleased") url = conversation; return; }
      if (dispatchFailure) throw new Error("CLICK_RESPONSE_LOST");
      if (args.type === "mouseReleased") sample = afterClick;
    },
  };
  const page = {
    cdp, url: () => url, load: async value => { url = value; }, focus() {}, insertText() {},
    async evaluate(_fn, args) {
      if (args.action === "focus") return { ready: true };
      if (["prepare", "confirm"].includes(args.action)) return { point: { x: 1, y: 1 } };
      if (args.action === "send") { url = conversation; return { clicked: true }; }
      if (args.action === "chat_mode") return { ready: true };
      if (sampleFailure) throw new Error("RENDERER_UNAVAILABLE");
      return sample;
    },
  };
  const host = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, settleMs: 50, clock });
  assert.equal((await host.submit(request)).delivery, "host_acknowledged");
  calls.length = 0; cdp.attached = attached;
  return { host, calls, sleeps,
    sample(value) { sample = value; }, afterClick(value) { afterClick = value; },
    onSleep(value) { onSleep = value; }, failAttach(value) { attachFailure = value; },
    failDispatch(value) { dispatchFailure = value; }, failSample(value) { sampleFailure = value; } };
}

test("a detached CDP port attaches before the one Stay click", async t => {
  const f = await fixture(t);
  assert.equal((await f.host.observe(request.requestId)).phase, "unknown");
  assert.deepEqual(f.calls, ["attach", "mousePressed", "mouseReleased"]);
  await f.host.observe(request.requestId);
  assert.deepEqual(f.calls, ["attach", "mousePressed", "mouseReleased"]);
});

test("attachment failure does not spend the durable Stay click", async t => {
  const f = await fixture(t);
  f.failAttach(true);
  assert.equal((await f.host.observe(request.requestId)).reason, "chat_work_handoff");
  assert.deepEqual(f.calls, ["attach"]);
  f.failAttach(false);
  assert.equal((await f.host.observe(request.requestId)).phase, "unknown");
  assert.deepEqual(f.calls, ["attach", "attach", "mousePressed", "mouseReleased"]);
});

test("an answer revealed by Stay must settle before it becomes a durable result", async t => {
  const f = await fixture(t, { attached: true });
  const complete = result => ({ phase: "complete", markerObserved: true, assistantProgress: true, chatUrl: conversation, result });
  f.afterClick(complete("first answer"));
  f.onSleep(ms => { if (ms === 50) f.sample(complete("finished answer")); });
  assert.equal((await f.host.observe(request.requestId)).phase, "running");
  assert.equal(await f.host.readResult(request.requestId), null);
  assert.equal((await f.host.observe(request.requestId)).phase, "complete");
  assert.equal(await f.host.readResult(request.requestId), "finished answer");
  // 150 is the send point's settle read before the one press.
  assert.deepEqual(f.sleeps, [150, 1000, 50, 50]);
  assert.deepEqual(f.calls, ["mousePressed", "mouseReleased"]);
});

test("a failed settling sample after Stay preserves delivery without publishing its first answer", async t => {
  const f = await fixture(t, { attached: true });
  f.afterClick({ phase: "complete", markerObserved: true, assistantProgress: true, chatUrl: conversation, result: "partial" });
  f.onSleep(ms => { if (ms === 50) f.failSample(true); });
  const seen = await f.host.observe(request.requestId);
  assert.deepEqual([seen.phase, seen.chatUrl, seen.recovery], ["load_failed", conversation, "exhausted"]);
  assert.equal(await f.host.readResult(request.requestId), null);
});

test("a lost mouse dispatch reply never retries the Stay click", async t => {
  const f = await fixture(t, { attached: true });
  f.failDispatch(true);
  await f.host.observe(request.requestId);
  f.failDispatch(false);
  await f.host.observe(request.requestId);
  assert.deepEqual(f.calls, ["mousePressed"]);
});
