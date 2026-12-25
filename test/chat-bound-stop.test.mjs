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

function page(index, now) {
  const url = conversation(index);
  const dom = new JSDOM("<main></main>" + composer, { url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 20, height: 20, left: 0, top: 0 });
  const doc = dom.window.document;
  dom.window.Date.now = now;
  const prompts = [];
  let stops = 0, guardedEvaluations = 0;
  let beforeProbe, beforeEffect, beforeRenderer, afterFocus, afterDraft;
  let loseClickReceipt = false, ignoreClick = false, beforeLook, looks = 0;
  const stopButton = () => doc.querySelector('[data-testid="stop-button"]');
  const active = () => {
    if (stopButton()) return;
    const stop = doc.createElement("button");
    stop.type = "button";
    stop.dataset.testid = "stop-button";
    stop.addEventListener("click", () => { stops++; if (!ignoreClick) stop.remove(); });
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
    insertText(text) {
      doc.querySelector("#prompt-textarea").append(text);
      afterDraft?.();
    },
    async evaluate(fn, args) {
      if (args.action === "boundStopProbe") await beforeProbe?.();
      if (args.action === "observe") beforeLook?.(++looks);
      assert.notEqual(args.action, "boundStopClick", "unguarded effect");
      const result = evaluate(fn, args);
      if (args.action === "focus") afterFocus?.();
      return result;
    },
    async evaluateBoundStop(fn, args, permit) {
      guardedEvaluations++;
      await beforeEffect?.(permit);
      if (permit.signal.aborted || now() >= permit.expiresAtMs) return { clicked: false };
      assert.equal(args.action, "boundStopClick");
      assert.equal(args.expiresAtMs, permit.expiresAtMs);
      const hook = beforeRenderer;
      beforeRenderer = undefined;
      hook?.(permit);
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
    beforeRenderer(hook) { beforeRenderer = hook; },
    afterFocus(hook) { afterFocus = hook; },
    afterDraft(hook) { afterDraft = hook; },
    duplicateMarker() {
      const copy = doc.querySelector('[data-message-author-role="user"]').cloneNode(true);
      doc.querySelector("main").append(copy);
      return () => copy.remove();
    },
    loseClickReceipt() { loseClickReceipt = true; },
    ignoreClick() { ignoreClick = true; },
    beforeLook(hook) { beforeLook = hook; looks = 0; },
    showStop(show) { show ? active() : stopButton()?.remove(); },
    approval(app) { stopButton()?.remove(); doc.querySelector("main").insertAdjacentHTML("beforeend", approval(app)); },
    finish() { stopButton()?.remove(); doc.querySelector("main").insertAdjacentHTML("beforeend", finish); },
    newerTurn() {
      doc.querySelector("main").insertAdjacentHTML("beforeend", '<div data-message-author-role="user">newer unrelated request</div>');
    },
  };
}

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-bound-stop-"));
  const clock = { at: Date.now(), now: () => clock.at, async sleep(ms) { clock.at += ms; } };
  const pages = new Map([["one", page(1, clock.now)], ["two", page(2, clock.now)], ["legacy", page(3, clock.now)]]);
  let lease = await acquireHostLease(home);
  let account = ACCOUNT, host = "fixture-host";
  let controller = new AbortController(), approvals = [], afterCheck;
  const checks = [], pending = new Map();
  const authority = {
    async verify(binding, stage) {
      checks.push([binding.turnId, stage]);
      await afterCheck?.(binding, stage);
      return account === binding.accountFingerprint && host === binding.webHostId ? controller.signal : null;
    },
    activePage: binding => pages.get(binding.turnId)?.port ?? null,
    submissionPage(binding, signal) {
      const p = pages.get(binding.turnId)?.port;
      if (!p) return null;
      const current = () => {
        if (signal.aborted || account !== binding.accountFingerprint || host !== binding.webHostId) throw new Error("fixture submission permit revoked");
      };
      return {
        url: p.url,
        assertActive: current,
        load(...args) { current(); return p.load(...args); },
        focus(...args) { current(); return p.focus(...args); },
        insertText(...args) { current(); return p.insertText(...args); },
        evaluate(...args) { current(); return p.evaluate(...args); },
      };
    },
    cancelPendingApproval(binding, cardId, permit) {
      if (permit.signal.aborted || clock.now() >= permit.expiresAtMs) return false;
      const entry = pending.get(binding.turnId);
      assert.equal(entry?.cardId, cardId, "do not abort a replacement prompt");
      approvals.push([binding.turnId, cardId]);
      entry.abort.abort();
      return true;
    },
  };
  const service = (withAuthority = true, overrides = {}, wrap = value => value, settleMs = 0) => new ChatSessionService({
    home, lease, clock, readinessMs: 0, settleMs, pageFor: id => pages.get(id).port,
    ...(withAuthority ? { boundStop: wrap({ ...authority, ...overrides }) } : {}),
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
    addPage(id, index) {
      const p = page(index, clock.now);
      pages.set(id, p);
      return p;
    },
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

for (const [stage, count] of [["the initial probe", 1], ["the pre-publication probe", 2]]) {
  test("a collision at " + stage + " is permanently quarantined without admission", async t => {
    const f = await fixture(t);
    const a = f.pages.get("one"), other = await f.journal("two"), request = f.request("one");
    let seen = 0, redraw;
    a.beforeProbe(() => { if (++seen === count) redraw = a.duplicateMarker(); });
    assert.deepEqual(await f.core.stopBound(request), { state: "stale" });
    const row = JSON.parse(await f.journal("one"));
    assert.equal(row.markerCount, 2);
    assert.equal(row.reason, "duplicate_marker");
    assert.equal(row.boundStopAdmitted, undefined);
    assert.equal(row.approvalCancelled, undefined);
    assert.equal(a.stops, 0);
    assert.equal(await f.journal("two"), other);
    redraw();
    let afterRestartProbes = 0;
    a.beforeProbe(() => { afterRestartProbes++; });
    const reopened = await f.restart();
    assert.deepEqual(await reopened.stopBound(f.request("one")), { state: "stale" });
    assert.equal(afterRestartProbes, 0, "the reopened host must not consult the redrawn page");
    assert.equal((await reopened.observe("one")).reason, "duplicate_marker");
    assert.equal(await reopened.readResult("one"), null);
    assert.equal(a.stops, 0);
    assert.deepEqual(f.approvals, []);
  });
}

test("a collision in the final renderer quarantines after admission without claiming cancellation", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one"), other = await f.journal("two");
  let redraw;
  a.beforeRenderer(() => { redraw = a.duplicateMarker(); });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  const row = JSON.parse(await f.journal("one"));
  assert.equal(row.boundStopAdmitted, true);
  assert.equal(row.approvalCancelled, undefined);
  assert.equal(row.markerCount, 2);
  assert.equal(row.reason, "duplicate_marker");
  assert.equal(await f.journal("two"), other);
  assert.deepEqual(f.approvals, []);
  redraw();
  const reopened = await f.restart();
  assert.deepEqual(await reopened.stopBound(f.request("one")), { state: "replayed" });
  assert.equal((await reopened.observe("one")).reason, "duplicate_marker");
  assert.equal(await reopened.readResult("one"), null);
  assert.equal(a.stops, 0);
});

test("arbitrary returned text or invalid collision metadata cannot alter the integrity journal", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one"), saved = await f.journal("one");
  const original = a.port.evaluate;
  a.port.evaluate = async (fn, args) => args.action === "boundStopProbe" ?
    { state: "ambiguous", reason: "duplicate_marker", markerCount: "999999999999999999" } : original(fn, args);
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "stale" });
  assert.equal(await f.journal("one"), saved);
  assert.equal(a.stops, 0);
});

test("an opt-in submission without a provider-guarded page fails closed", async t => {
  const f = await fixture(t);
  const a = f.addPage("fresh", 4);
  const unsupported = f.service(true, { submissionPage: undefined });
  assert.throws(() => unsupported.submit(f.jobs("fresh")), /CHAT_BOUND_STOP_SCOPE_INVALID/);
  await assert.rejects(f.journal("fresh"), { code: "ENOENT" });
  assert.deepEqual(a.prompts, []);
});

for (const [name, hook] of [["during readiness", "afterFocus"], ["after authorized typing but before send", "afterDraft"]]) {
  test("bound submit refuses account drift " + name, async t => {
    const f = await fixture(t);
    const a = f.addPage("fresh", 4), other = await f.journal("two");
    a[hook](() => f.switchAccount(fingerprint("other-account")));
    const result = await f.core.submit(f.jobs("fresh"));
    assert.equal(result.delivery, "not_sent");
    assert.deepEqual(a.prompts, []);
    if (hook === "afterFocus") assert.equal(a.doc.querySelector("#prompt-textarea").textContent, "");
    assert.equal(await f.journal("two"), other);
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
  const waiting = f.core.stopBound(f.request("one", { expiresAtMs: f.clock.now() + 750 }));
  assert.equal(await Promise.race([entered.then(() => "entered"), waiting.then(result => result.state)]), "entered");
  const unaffected = f.core.stopBound(f.request("two"));
  assert.deepEqual(await waiting, { state: "expired" });
  assert.equal(await f.journal("one"), first);
  assert.equal(f.pages.get("one").stops, 0);
  assert.deepEqual(await unaffected, { state: "stopped" });
  assert.notEqual(await f.journal("two"), other);
  assert.equal(f.pages.get("two").stops, 1);
});

test("the serialized click independently refuses the exact deadline even while the Node timer is live", async t => {
  const f = await fixture(t);
  const one = f.pages.get("one"), two = await f.journal("two");
  const rendererSignals = [];
  one.beforeRenderer(permit => {
    rendererSignals.push(permit.signal.aborted);
    f.clock.at = permit.expiresAtMs; // Jump the renderer wall clock, not the Node timer.
    rendererSignals.push(permit.signal.aborted);
  });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.deepEqual(rendererSignals, [false, false], "the renderer ran while the Node timer was live");
  assert.equal(one.guardedEvaluations, 1);
  assert.equal(one.stops, 0);
  assert.equal(await f.journal("two"), two);
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "replayed" });
});

test("the trusted dispatch guard also refuses expiry before queueing a renderer task", async t => {
  const f = await fixture(t);
  const one = f.pages.get("one");
  let queued = 0, dispatchSignal;
  one.beforeEffect(permit => {
    dispatchSignal = permit.signal.aborted;
    f.clock.at = permit.expiresAtMs + 1;
  });
  one.beforeRenderer(() => { queued++; });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.equal(dispatchSignal, false);
  assert.equal(queued, 0, "an expired request must not be queued");
  assert.equal(one.guardedEvaluations, 1);
  assert.equal(one.stops, 0);
});

test("lost click receipt cannot click twice and is not reported as stopped", async t => {
  const f = await fixture(t);
  f.pages.get("one").loseClickReceipt();
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "replayed" });
  assert.equal(f.pages.get("one").stops, 1);
  assert.equal(f.pages.get("two").stops, 0);
});

test("an accepted click is not a stop until the page shows the end", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one");
  a.ignoreClick();
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  assert.equal(a.stops, 1);
  assert.equal((await f.core.observe("one")).phase, "running");
  const reopened = await f.restart();
  assert.deepEqual(await reopened.stopBound(f.request("one")), { state: "replayed" });
  assert.equal((await reopened.observe("one")).phase, "running", "a restart must not turn the click into an end");
  a.finish();
  assert.equal((await reopened.observe("one")).phase, "complete");
  assert.equal(a.stops, 1);
});

test("a collision seen while waiting for the end stays quarantined after a redraw and a restart", async t => {
  const f = await fixture(t);
  const a = f.pages.get("one"), other = await f.journal("two");
  a.ignoreClick();
  let redraw;
  a.beforeLook(look => { if (look === 2) redraw = a.duplicateMarker(); });
  assert.deepEqual(await f.core.stopBound(f.request("one")), { state: "unconfirmed" });
  const row = JSON.parse(await f.journal("one"));
  assert.deepEqual([row.markerCount, row.reason, row.boundStopAdmitted], [2, "duplicate_marker", true]);
  redraw();
  a.finish();
  for (const core of [f.core, await f.restart()]) {
    assert.equal((await core.observe("one")).reason, "duplicate_marker");
    assert.equal(await core.readResult("one"), null);
  }
  assert.equal(a.stops, 1);
  assert.equal(await f.journal("two"), other);
});

// Looks are 200 ms apart and the request lives for 5 seconds. The real page function reads each state.
for (const [name, hidden, state] of [
  ["for the whole settle time is an end", look => look >= 3, "stopped"],
  ["again and again for less than the settle time is not", look => look % 10 !== 0, "unconfirmed"],
  ["too late to settle before the deadline is not", look => look >= 17, "unconfirmed"],
]) {
  test("a Stop control that is gone " + name, async t => {
    const f = await fixture(t);
    const a = f.pages.get("one"), core = f.service(true, {}, undefined, 2_000);
    a.ignoreClick();
    a.beforeLook(look => a.showStop(!hidden(look)));
    const startedAt = f.clock.now();
    assert.deepEqual(await core.stopBound(f.request("one")), { state });
    assert.equal(f.clock.now() - startedAt, state === "stopped" ? 2_400 : 5_000);
    assert.equal(JSON.parse(await f.journal("one")).phase, state === "stopped" ? "stopped" : "running");
    assert.equal(a.stops, 1);
  });
}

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

test("class-backed authority methods retain their receiver and original hooks", async t => {
  const f = await fixture(t);
  const p = f.pages.get("one");
  p.approval("Fixture A");
  const { approval: card } = await f.core.observe("one");
  const signal = f.holdApproval("one", card.id);
  class Authority {
    #inner;
    constructor(inner) { this.#inner = inner; }
    verify(...args) { return this.#inner.verify(...args); }
    activePage(...args) { return this.#inner.activePage(...args); }
    submissionPage(...args) { return this.#inner.submissionPage(...args); }
    cancelPendingApproval(...args) { return this.#inner.cancelPendingApproval(...args); }
  }
  let frontend;
  const service = f.service(true, {}, inner => (frontend = new Authority(inner)));
  frontend.verify = () => assert.fail("constructor must snapshot authority methods");
  frontend.activePage = frontend.verify;
  frontend.submissionPage = frontend.verify;
  frontend.cancelPendingApproval = frontend.verify;
  const fresh = f.addPage("fresh", 4);
  assert.equal((await service.submit(f.jobs("fresh"))).delivery, "host_acknowledged");
  assert.equal(fresh.prompts.length, 1);
  assert.deepEqual(await service.stopBound(f.request("one")), { state: "approval_cancelled" });
  assert.equal(signal.aborted, true);
  assert.deepEqual(f.approvals, [["one", card.id]]);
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
  const unchanged = await f.core.observe("one");
  assert.equal(unchanged.phase, "blocked");
  assert.equal(unchanged.approval, undefined, "admitted Stop must not display a card it can never resolve");
  assert.equal(unchanged.approvalCancelled, undefined, "display suppression is not a cancellation receipt");
  assert.deepEqual(await f.core.resolveApproval("one", { cardId: card.id, decision: "allow_once" }), {
    clicked: false, reason: "approval_changed", observation: unchanged,
  });
  assert.equal(await f.journal("two"), other);
  assert.equal(p.guardedEvaluations, 0);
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
