import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const fingerprint = value => createHash("sha256").update(value).digest("hex");
const ACCOUNT = fingerprint("fixture-account");
const scope = id => ({
  version: 1, webHostId: "fixture-host", accountFingerprint: ACCOUNT, threadId: "thread-" + id, turnId: id,
});
const conversation = index => "https://chatgpt.com/c/00000000-0000-4000-8000-00000000000" + index;
const composer = '<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button">Send</button></form>';
const finish = '<div data-message-author-role="assistant"><p class="markdown">A finished fixture answer</p><button data-testid="copy-turn-action-button">Copy</button></div>';
const approval = app => '<div><div role="alert"><p>Allow ChatGPT to use ' + app + '?</p></div><button>Deny</button><button>Allow once</button></div>';

function page(index) {
  const url = conversation(index);
  const dom = new JSDOM("<main></main>" + composer, { url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 20, height: 20, left: 0, top: 0 });
  const doc = dom.window.document;
  const prompts = [];
  let stops = 0, guardedEvaluations = 0;
  let beforeProbe, beforeEffect;
  let loseClickReceipt = false;
  const stopButton = () => doc.querySelector('[data-testid="stop-button"]');
  const active = () => {
    if (stopButton()) return;
    const stop = doc.createElement("button");
    stop.type = "button";
    stop.dataset.testid = "stop-button";
    stop.addEventListener("click", () => { stops++; stop.remove(); });
    doc.querySelector("form").append(stop);
  };
  doc.querySelector('[data-testid="send-button"]').addEventListener("click", () => {
    const draft = doc.querySelector("#prompt-textarea");
    const user = doc.createElement("div");
    user.dataset.messageAuthorRole = "user";
    user.textContent = draft.textContent;
    prompts.push(user.textContent);
    doc.querySelector("main").append(user);
    draft.replaceChildren();
    active();
  });
  // The same production DOM function executes in a fresh synthetic browser world.
  const evaluate = (fn, args) => dom.window.eval("(" + fn.toString() + ")(" + JSON.stringify(args) + ")");
  const port = {
    url: () => dom.window.location.href,
    load: () => assert.fail("bound-stop fixture must not navigate"),
    focus() {},
    insertText(text) { doc.querySelector("#prompt-textarea").append(text); },
    async evaluate(fn, args) {
      if (args.action === "boundStopProbe") await beforeProbe?.();
      assert.notEqual(args.action, "boundStopClick", "unguarded effect");
      return evaluate(fn, args);
    },
    async evaluateBoundStop(fn, args, signal) {
      guardedEvaluations++;
      await beforeEffect?.(signal);
      if (signal.aborted) return { clicked: false };
      assert.equal(args.action, "boundStopClick");
      const result = evaluate(fn, args);
      if (loseClickReceipt) throw new Error("fixture dropped the click response");
      return result;
    },
  };
  return {
    dom, port, doc, url, prompts,
    get stops() { return stops; },
    get guardedEvaluations() { return guardedEvaluations; },
    beforeProbe(hook) { beforeProbe = hook; },
    beforeEffect(hook) { beforeEffect = hook; },
    loseClickReceipt() { loseClickReceipt = true; },
    approval(app) { stopButton()?.remove(); doc.querySelector("main").insertAdjacentHTML("beforeend", approval(app)); },
    finish() { stopButton()?.remove(); doc.querySelector("main").insertAdjacentHTML("beforeend", finish); },
    newerTurn() {
      doc.querySelector("main").insertAdjacentHTML("beforeend", '<div data-message-author-role="user">newer unrelated request</div>');
    },
  };
}

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-bound-stop-"));
  const pages = new Map([["one", page(1)], ["two", page(2)], ["legacy", page(3)]]);
  let lease = await acquireHostLease(home);
  let account = ACCOUNT, host = "fixture-host";
  let controller = new AbortController(), approvals = [], afterCheck;
  const checks = [], pending = new Map();
  const clock = { at: Date.now(), now: () => clock.at, async sleep(ms) { clock.at += ms; } };
  const authority = {
    async verify(binding, stage) {
      checks.push([binding.turnId, stage]);
      await afterCheck?.(binding, stage);
      return account === binding.accountFingerprint && host === binding.webHostId ? controller.signal : null;
    },
    activePage: binding => pages.get(binding.turnId)?.port ?? null,
    cancelPendingApproval(binding, cardId, signal) {
      assert.equal(signal.aborted, false);
      const entry = pending.get(binding.turnId);
      assert.equal(entry?.cardId, cardId, "do not abort a replacement prompt");
      approvals.push([binding.turnId, cardId]);
      entry.abort.abort();
      return true;
    },
  };
  const service = (withAuthority = true, overrides = {}) => new ChatSessionService({
    home, lease, clock, readinessMs: 0, settleMs: 0, pageFor: id => pages.get(id).port,
    ...(withAuthority ? { boundStop: { ...authority, ...overrides } } : {}),
  });
  const jobs = id => ({
    requestId: id, session: { mode: "continue", chatUrl: pages.get(id).url }, instruction: "fixture text", maxResumes: 0,
    ...(id !== "legacy" ? { boundStopScope: scope(id) } : {}),
  });
  const core = service();
  t.after(async () => {
    await lease.release();
    for (const p of pages.values()) p.dom.window.close();
    await rm(home, { recursive: true, force: true });
  });
  for (const id of ["one", "two", "legacy"]) {
    assert.equal((await core.submit(jobs(id))).delivery, "host_acknowledged");
    assert.equal((await core.observe(id)).phase, "running");
  }
  checks.length = 0;
  return {
    core, checks, clock, pages, jobs, approvals, service,
    holdApproval(id, cardId) {
      const abort = new AbortController();
      pending.set(id, { cardId, abort });
      return abort.signal;
    },
    async restart() {
      await lease.release();
      lease = await acquireHostLease(home);
      return service();
    },
    release() { return lease.release(); },
    // The trusted driver revokes outstanding permits as soon as it loses authority.
    switchAccount(value) { account = value; controller.abort(); controller = new AbortController(); },
    switchHost(value) { host = value; controller.abort(); controller = new AbortController(); },
    afterCheck(fn) { afterCheck = fn; },
    request: (id, overrides = {}) => ({ requestId: id, scope: scope(id), expiresAtMs: clock.now() + 5_000, ...overrides }),
    journal: id => readFile(path.join(home, "chat-jobs-v1", fingerprint(id) + ".json"), "utf8"),
  };
}

test("wrong account, host, thread or turn and expired/unsupported calls leave both active jobs unchanged", async t => {
  const f = await fixture(t);
  const { core } = f;
  const before = await Promise.all(["one", "two", "legacy"].map(f.journal));
  const one = f.request("one");
  for (const mismatch of [{ version: 2 }, { accountFingerprint: fingerprint("other") },
    { webHostId: "other-host" }, { threadId: "other-thread" }, { turnId: "two" }]) {
    assert.deepEqual(await core.stopBound({ ...one, scope: { ...one.scope, ...mismatch } }), { state: "denied" });
  }
  assert.deepEqual(await core.stopBound(f.request("missing")), { state: "denied" });
  assert.deepEqual(await core.stopBound(f.request("legacy")), { state: "denied" });
  assert.deepEqual(await core.stopBound({ ...one, expiresAtMs: f.clock.now() }), { state: "expired" });
  assert.deepEqual(await core.stopBound({ ...one, expiresAtMs: f.clock.now() + 30_001 }), { state: "expired" });
  assert.deepEqual(await f.service(false).stopBound(one), { state: "unsupported" });
  const p = f.pages.get("one");
  delete p.port.evaluateBoundStop;
  assert.deepEqual(await core.stopBound(one), { state: "unsupported" });
  f.switchAccount(fingerprint("other"));
  assert.deepEqual(await core.stopBound(one), { state: "denied" });
  f.switchAccount(ACCOUNT);
  f.switchHost("other-host");
  assert.deepEqual(await core.stopBound(one), { state: "denied" });
  await assert.rejects(core.stop("one"), /CHAT_BOUND_STOP_REQUIRED/);
  await assert.rejects(core.cancelApproval("one"), /CHAT_BOUND_STOP_REQUIRED/);
  await assert.rejects(core.submit({ ...f.jobs("legacy"), boundStopScope: scope("legacy") }), /CHAT_BOUND_STOP_UNVERIFIED/);
  f.switchHost("fixture-host");
  await assert.rejects(core.submit({ ...f.jobs("legacy"), boundStopScope: scope("legacy") }), /CHAT_REQUEST_CONFLICT/);
  assert.deepEqual(await Promise.all(["one", "two", "legacy"].map(f.journal)), before);
  assert.deepEqual([...f.pages.values()].map(p => [p.stops, p.guardedEvaluations]), [[0, 0], [0, 0], [0, 0]]);
  assert.deepEqual(f.approvals, []);
  assert.equal((await core.stop("legacy")).phase, "stopped", "old unbound stop still works");
});

test("one active job is stopped once under the lease, replay from concurrent calls or restart cannot touch another job", async t => {
  const f = await fixture(t);
  const other = await f.journal("two");
  const req = f.request("one");
  assert.deepEqual(await Promise.all([f.core.stopBound(req), f.core.stopBound(req)]),
    [{ state: "stopped" }, { state: "replayed" }]);
  assert.equal(f.pages.get("one").stops, 1);
  assert.equal(f.pages.get("two").stops, 0);
  assert.equal(await f.journal("two"), other);
  const saved = await f.journal("one");
  assert.equal(JSON.parse(saved).approvalCancelled, true);
  assert(!saved.includes("fixture-host") && !saved.includes(ACCOUNT), "persist only the binding digest");
  const reopened = await f.restart();
  assert.deepEqual(await reopened.stopBound(f.request("one")), { state: "replayed" });
  assert.equal(await f.journal("one"), saved);
  assert.equal(f.pages.get("one").stops, 1);
});

test("a terminal or replaced turn and a revoked/expired preflight do not write a job", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one"), b = f.pages.get("two");
  const before = await Promise.all(["one", "two"].map(f.journal));
  a.finish(); // The stored status still says running.
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "stale" });
  let probes = 0;
  b.beforeProbe(() => { if (++probes === 2) f.switchHost("replacement-host"); });
  assert.deepEqual(await f.core.stopBound(f.request("two")), { state: "denied" });
  f.switchHost("fixture-host");
  b.beforeProbe(() => { f.clock.at += 5_001; });
  assert.deepEqual(await f.core.stopBound(f.request("two")), { state: "expired" });
  b.beforeProbe(undefined);
  f.afterCheck((_binding, stage) => { if (stage === "admit" && ++probes === 4) b.newerTurn(); });
  probes = 2;
  assert.deepEqual(await f.core.stopBound(f.request("two")), { state: "stale" });
  assert.deepEqual(await Promise.all(["one", "two"].map(f.journal)), before);
  assert.deepEqual([a.stops, b.stops], [0, 0]);
});

for (const [name, change] of [
  ["different account after account checks", f => f.switchAccount(fingerprint("other"))],
  ["registration replacement after account checks", f => f.switchHost("replacement-host")],
  ["lease release with queued evaluation", f => { void f.release(); }],
  ["newer turn immediately before click", f => f.pages.get("one").newerTurn()],
  ["duplicate marker immediately before click", f => {
    const doc = f.pages.get("one").doc;
    doc.querySelector("main").append(doc.querySelector('[data-message-author-role="user"]').cloneNode(true));
  }],
]) {
  test(name + " permits no click or collateral state", async t => {
    const f = await fixture(t);
    const a = f.pages.get("one"), b = f.pages.get("two");
    a.beforeEffect(() => change(f));
    const untouched = await f.journal("two");
    assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
    assert.equal(a.guardedEvaluations, 1);
    assert.equal(a.stops, 0);
    assert.equal(b.stops, 0);
    assert.deepEqual(f.approvals, []);
    assert.equal(await f.journal("two"), untouched);
    assert.equal(JSON.parse(await f.journal("one")).boundStopAdmitted, true);
  });
}

test("a hung frontend check expires and releases the lease queue without mutation", async t => {
  const f = await fixture(t);
  const first = await f.journal("one"), other = await f.journal("two");
  let notify;
  const entered = new Promise(resolve => { notify = resolve; });
  f.afterCheck((binding, stage) => {
    if (binding.turnId !== "one" || stage !== "admit") return;
    notify();
    return new Promise(() => {});
  });
  // A ref'ed timer keeps the fake process alive while the built-in permit expires.
  const keepAlive = setTimeout(() => {}, 8_000);
  t.after(() => clearTimeout(keepAlive));
  const waiting = f.core.stopBound(f.request("one", { expiresAtMs: f.clock.now() + 500 }));
  await entered;
  const unaffected = f.core.stopBound(f.request("two"));
  assert.deepEqual(await waiting, { state: "expired" });
  assert.equal(await f.journal("one"), first);
  assert.equal(f.pages.get("one").stops, 0);
  assert.deepEqual(await unaffected, { state: "stopped" });
  assert.notEqual(await f.journal("two"), other);
  assert.equal(f.pages.get("two").stops, 1);
});

test("lost click receipt cannot click twice and is not reported as stopped", async t => {
  const f = await fixture(t);
  f.pages.get("one").loseClickReceipt();
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "replayed" });
  assert.equal(f.pages.get("one").stops, 1);
  assert.equal(f.pages.get("two").stops, 0);
});

test("bound Stop verifies and aborts only the exact pending approval, never Allow or Deny", { timeout: 8_000 }, async t => {
  const f = await fixture(t);
  f.pages.get("one").approval("Fixture A");
  f.pages.get("two").approval("Fixture B");
  const [a, b] = await Promise.all(["one", "two"].map(id => f.core.observe(id)));
  const first = f.holdApproval("one", a.approval.id), second = f.holdApproval("two", b.approval.id);
  const one = await f.journal("one"), two = await f.journal("two");
  f.switchAccount(fingerprint("different"));
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "denied" });
  assert.equal(await f.journal("one"), one);
  assert(!first.aborted && !second.aborted);
  f.switchAccount(ACCOUNT);
  const pending = new Promise(resolve => first.addEventListener("abort", resolve, { once: true }));
  const [receipt] = await Promise.all([f.core.stopBound(f.request("one")), pending]);
  assert.deepEqual(receipt, { state: "approval_cancelled" });
  assert.deepEqual(f.approvals, [["one", a.approval.id]]);
  assert(!second.aborted);
  assert.equal((await f.core.resolveApproval("one", { cardId: a.approval.id, decision: "allow_once" })).reason, "approval_cancelled");
  assert.equal(await f.journal("two"), two);
  assert.equal(f.pages.get("one").guardedEvaluations, 0, "do not click Stop or approval controls for blocked cards");
  assert.equal(f.pages.get("two").guardedEvaluations, 0);
});

test("the frontend cannot create a missing page or fall back to an unguarded approval abort", async t => {
  const f = await fixture(t);
  const p = f.pages.get("one");
  const initial = await f.journal("one");
  const missing = f.service(true, { activePage: () => null });
  assert.deepEqual(await missing.stopBound(f.request("one")), { state: "stale" });
  assert.equal(await f.journal("one"), initial);
  p.approval("Fixture A");
  const { approval: card } = await f.core.observe("one");
  const pending = f.holdApproval("one", card.id), saved = await f.journal("one");
  const noHook = f.service(true, { cancelPendingApproval: undefined });
  assert.deepEqual(await noHook.stopBound(f.request("one")), { state: "unsupported" });
  assert.equal(await f.journal("one"), saved);
  assert.equal(pending.aborted, false);
});

test("replacement of the approval during effect authorization never aborts either prompt", async t => {
  const f = await fixture(t);
  const p = f.pages.get("one");
  p.approval("Fixture A");
  const { approval: card } = await f.core.observe("one");
  const pending = f.holdApproval("one", card.id);
  f.afterCheck((_binding, stage) => {
    if (stage === "effect") p.doc.querySelector('[role="alert"] p').textContent = "Allow ChatGPT to use Replacement?";
  });
  const other = await f.journal("two");
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.equal(pending.aborted, false);
  assert.deepEqual(f.approvals, []);
  assert.equal(await f.journal("two"), other);
});

test("a reworded approval before admission is read-only and never aborts the replacement", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one");
  a.approval("Fixture A");
  const { approval: card } = await f.core.observe("one");
  const signal = f.holdApproval("one", card.id);
  const container = a.doc.querySelector('[role="alert"]');
  container.firstElementChild.textContent = "Allow ChatGPT to use unrelated replacement?";
  const markup = container.outerHTML, record = await f.journal("one");
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "stale" });
  assert.equal(container.outerHTML, markup, "the probe must not assign a new approval ID");
  assert.equal(await f.journal("one"), record);
  assert.equal(signal.aborted, false);
  assert.deepEqual(f.approvals, []);
});
