import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const request = { requestId: "job", session: { mode: "new" }, instruction: "fixture", maxResumes: 2 };
// The submit reads the send point again at most this many times (chat.mjs SEND_SETTLE_READS).
const SETTLE_READS = 10;

async function harness(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const lease = await acquireHostLease(home);
  let url = "about:blank", draft, clicks = 0, loads = [], sample = { phase: "unknown" }, lost = false, blocked = false;
  let active = true, focusReply = null, onSleep = () => {}, onLoad = () => {};
  let prepareReply = { point: { x: 25, y: 35 } }, confirmReply, failInput = false, attached = true, failAttach = false, attaches = 0, prepares = 0;
  const input = [], actions = [], replies = {};
  let onInput = () => {};
  const clock = { at: 0, now: () => clock.at, async sleep(ms) { clock.at += ms; onSleep(); } };
  const page = {
    url: () => url,
    load: async value => { loads.push(value); url = value; onLoad(); },
    focus: () => {},
    assertActive: () => { if (!active) throw new Error("TAKEOVER"); },
    insertText: text => { draft = text; },
    async evaluate(_fn, args) {
      actions.push(args.action);
      if (replies[args.action]) return replies[args.action](args);
      if (args.action === "focus") return focusReply ?? (blocked ? { phase: "blocked" } : { ready: true });
      if (args.action === "send") {
        assert.equal(draft, args.draft);
        assert.match(draft, /^\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
        clicks++;
        if (lost) throw new Error("RESPONSE_LOST");
        return { clicked: true };
      }
      if (args.action === "confirm") return confirmReply ?? prepareReply;
      if (args.action === "prepare") {
        prepares++;
        assert.match(args.draft, /^\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
        return prepareReply;
      }
      if (args.action === "stop") return { clicked: true };
      return sample;
    },
  };
  const make = (current, options) => new ChatSessionService({ home, lease: current, pageFor: () => page, readinessMs: 0, ...options });
  const cdp = {
    isAttached: () => attached,
    attach() { attaches++; if (failAttach) throw new Error("ATTACH_FAILED"); attached = true; },
    async sendCommand(method, params) {
    if (!attached) throw new Error("DETACHED");
    input.push([method, params.type]);
    await onInput(params.type);
    if (failInput && params.type === "mousePressed") throw new Error("RESPONSE_LOST");
  } };
  return { home, lease, make, clock, get clicks() { return clicks; }, loads, input, actions,
    get draft() { return draft; },
    useCdp(options = {}) { page.cdp = cdp; attached = options.attached ?? true; failAttach = options.failAttach ?? false; },
    get attaches() { return attaches; }, get prepares() { return prepares; }, confirm(reply) { confirmReply = reply; }, prepare(reply) { prepareReply = reply; }, failInput() { failInput = true; },
    presses: () => input.filter(([, type]) => type === "mousePressed").length,
    onInput(callback) { onInput = callback; }, reply(action, callback) { replies[action] = callback; },
    focus(reply) { focusReply = reply; }, onSleep(callback) { onSleep = callback; }, onLoad(callback) { onLoad = callback; },
    sample(next, at = conversation) { sample = next; url = at; },
    lose() { lost = true; }, block() { blocked = true; }, takeOver() { active = false; } };
}

test("new job clicks once, matches delivery and preserves its finished result across hosts", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  const [a, b] = await Promise.all([host.submit(request), host.submit(request)]);
  assert.deepEqual(a, b);
  assert.equal(f.clicks, 1);
  assert.deepEqual(f.loads, ["https://chatgpt.com/"]);
  f.sample({ phase: "running", markerObserved: true, assistantProgress: true, chatUrl: conversation });
  assert.equal((await host.observe("job")).delivery, "progress_observed");
  f.sample({ phase: "complete", markerObserved: true, result: "answer", chatUrl: conversation });
  assert.equal((await host.observe("job")).phase, "complete");
  await f.lease.release();
  const next = await acquireHostLease(f.home);
  const restarted = f.make(next);
  assert.equal(await restarted.readResult("job"), "answer");
  const evidence = await restarted.readResultEvidence("job");
  assert.equal(evidence.text, "answer");
  assert.match(evidence.marker, /^\[akra-chat:[a-f0-9-]{36}\]$/);
  assert.equal(await restarted.readResultEvidence("missing"), null);
  await restarted.submit(request);
  await assert.rejects(restarted.submit({ ...request, instruction: "different" }), /CHAT_REQUEST_CONFLICT/);
  assert.equal(f.clicks, 1);
  await next.release();
});

test("lost send reply stays uncertain after restart and can be confirmed by observation", async t => {
  const f = await harness(t);
  f.lose();
  assert.equal((await f.make(f.lease).submit(request)).delivery, "send_uncertain");
  await f.lease.release();
  const next = await acquireHostLease(f.home);
  const host = f.make(next);
  assert.equal((await host.submit(request)).delivery, "send_uncertain");
  assert.equal(f.clicks, 1);
  f.sample({ phase: "running", markerObserved: true });
  assert.equal((await host.observe("job")).delivery, "message_observed");
  assert.equal((await host.stop("job")).phase, "stopped");
  await next.release();
});

test("two frontends share one lease, and dead owner recovery elects one winner", async t => {
  const f = await harness(t);
  const denied = await acquireHostLease(f.home);
  assert.equal(denied, null);
  await assert.rejects(f.make(denied).submit(request), /CHAT_HOST_BUSY/);
  assert.equal(f.clicks, 0);
  await f.lease.release();
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `import {acquireHostLease} from "./chat.mjs"; if (!await acquireHostLease(process.argv[1])) process.exitCode=1`, f.home],
  { cwd: root });
  const winners = (await Promise.all(Array.from({ length: 8 }, () => acquireHostLease(f.home)))).filter(Boolean);
  assert.equal(winners.length, 1);
  await winners[0].release();
});

test("bounded recovery reloads an exact persisted URL and never clicks send again", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  await host.submit({ ...request, session: { mode: "continue", chatUrl: conversation } });
  f.sample({ phase: "disconnected", markerObserved: true, chatUrl: conversation });
  assert.equal((await host.observe("job")).recovery, "in_progress");
  assert.equal((await host.observe("job")).recovery, "exhausted");
  assert.equal((await host.observe("job")).resumes, 2);
  assert.deepEqual(f.loads, [conversation, conversation, conversation]);
  assert.equal(f.clicks, 1);
});

test("temporary mode uses its own URL, and login and takeover send zero times", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  f.block();
  const blocked = await host.submit({ ...request, session: { mode: "temporary" } });
  assert.equal(blocked.phase, "blocked");
  assert.equal(blocked.delivery, "not_sent");
  assert.deepEqual(f.loads, ["https://chatgpt.com/?temporary-chat=true"]);
  f.takeOver();
  await host.submit({ ...request, requestId: "takeover" });
  assert.equal(f.clicks, 0);
  assert.equal(f.loads.length, 1);
});

test("a rate limit cools the account down 5, 15, then 30 minutes without touching the page", async t => {
  const f = await harness(t);
  const host = f.make(f.lease, { clock: f.clock, settleMs: 0 });
  const minutes = 60_000;
  f.focus({ ready: false, phase: "limited", reason: "rate_limited" });
  const limited = await host.submit(request);
  assert.deepEqual([limited.delivery, limited.phase, limited.reason], ["not_sent", "limited", "rate_limited"]);
  assert.deepEqual(host.status(), { host: true, reason: "chat_rate_limited", cooldownMs: 5 * minutes });
  f.focus(null);
  const loads = f.loads.length;
  const cooling = await host.submit({ ...request, requestId: "later" });
  assert.deepEqual([cooling.delivery, cooling.phase, cooling.reason], ["not_sent", "limited", "cooldown"]);
  assert.equal(f.loads.length, loads);
  f.clock.at += 5 * minutes;
  assert.deepEqual(host.status(), { host: true });
  f.focus({ ready: false, phase: "limited", reason: "rate_limited" });
  await host.submit({ ...request, requestId: "again" });
  assert.equal(host.status().cooldownMs, 15 * minutes);
  f.clock.at += 15 * minutes;
  await host.submit({ ...request, requestId: "third" });
  assert.equal(host.status().cooldownMs, 30 * minutes);
  f.clock.at += 30 * minutes;
  await host.submit({ ...request, requestId: "fourth" });
  assert.equal(host.status().cooldownMs, 30 * minutes);
  // After the wait the same request ID sends, and a finished answer resets the steps.
  f.clock.at += 30 * minutes;
  f.focus(null);
  assert.equal((await host.submit({ ...request, requestId: "later" })).delivery, "host_acknowledged");
  assert.equal(f.clicks, 1);
  f.sample({ phase: "complete", markerObserved: true, result: "answer" });
  assert.equal((await host.observe("later")).phase, "complete");
  await host.submit({ ...request, requestId: "after" });
  f.sample({ phase: "limited", reason: "rate_limited" });
  assert.equal((await host.observe("after")).reason, "rate_limited");
  assert.equal(host.status().cooldownMs, 5 * minutes);
});

test("consecutive sends to the open conversation do not reload it", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  f.sample({ phase: "unknown" }, conversation);
  const session = { mode: "continue", chatUrl: conversation };
  await host.submit({ ...request, session });
  await host.submit({ ...request, requestId: "next", session });
  assert.deepEqual(f.loads, []);
  assert.equal(f.clicks, 2);
});

test("an answer is complete only when it stays the same through the settle time", async t => {
  const f = await harness(t);
  const host = f.make(f.lease, { clock: f.clock, settleMs: 2_000 });
  await host.submit(request);
  f.sample({ phase: "complete", markerObserved: true, result: "part" });
  f.onSleep(() => f.sample({ phase: "complete", markerObserved: true, result: "part and more" }));
  assert.equal((await host.observe("job")).phase, "running");
  assert.equal(await host.readResult("job"), null);
  f.onSleep(() => {});
  assert.equal((await host.observe("job")).phase, "complete");
  assert.equal(await host.readResult("job"), "part and more");
  assert.equal(f.clock.at, 4_000);
});

test("a second temporary job on the same URL starts from a fresh load", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  const temporary = "https://chatgpt.com/?temporary-chat=true";
  f.sample({ phase: "unknown" }, temporary);
  await host.submit({ ...request, session: { mode: "temporary" } });
  await host.submit({ ...request, requestId: "next", session: { mode: "temporary" } });
  assert.deepEqual(f.loads, [temporary, temporary]);
});

test("a completion seen after a recovery load also waits for the settle time", async t => {
  const f = await harness(t);
  const host = f.make(f.lease, { clock: f.clock, settleMs: 2_000 });
  await host.submit({ ...request, session: { mode: "continue", chatUrl: conversation } });
  f.sample({ phase: "disconnected", markerObserved: true, chatUrl: conversation });
  f.onLoad(() => f.sample({ phase: "complete", markerObserved: true, result: "part", chatUrl: conversation }));
  f.onSleep(() => f.sample({ phase: "complete", markerObserved: true, result: "part and more", chatUrl: conversation }));
  assert.equal((await host.observe("job")).phase, "running");
  assert.equal(await host.readResult("job"), null);
});

test("a failure during the settle time keeps the first sample's conversation URL for recovery", async t => {
  const f = await harness(t);
  const host = f.make(f.lease, { clock: f.clock, settleMs: 2_000 });
  await host.submit(request);
  f.sample({ phase: "complete", markerObserved: true, result: "answer", chatUrl: conversation });
  f.onSleep(() => f.sample({ phase: "disconnected" }));
  f.onLoad(() => f.sample({ phase: "running", markerObserved: true, chatUrl: conversation }));
  const observed = await host.observe("job");
  assert.deepEqual([observed.phase, observed.recovery, observed.resumes, observed.chatUrl], ["running", "none", 1, conversation]);
  assert.equal(await host.readResult("job"), null);
});

test("a limit seen after delivery keeps the conversation URL for a later recovery", async t => {
  const f = await harness(t);
  const host = f.make(f.lease, { clock: f.clock, settleMs: 0 });
  await host.submit(request);
  f.sample({ phase: "limited", reason: "rate_limited", markerObserved: true, assistantProgress: true, chatUrl: conversation });
  const limited = await host.observe("job");
  assert.deepEqual([limited.phase, limited.delivery, limited.chatUrl], ["limited", "progress_observed", conversation]);
  f.sample({ phase: "unknown" }, "about:blank");
  f.onLoad(() => f.sample({ phase: "running", markerObserved: true, chatUrl: conversation }));
  const recovered = await host.observe("job");
  assert.deepEqual([recovered.phase, recovered.recovery], ["running", "none"]);
  assert.equal(f.loads.at(-1), conversation);
});

test("a Work conversation is refused with its reason and nothing is sent", async t => {
  const f = await harness(t);
  f.focus({ ready: false, clicked: false, phase: "blocked", reason: "work_mode" });
  const refused = await f.make(f.lease).submit({ ...request, session: { mode: "continue", chatUrl: conversation } });
  assert.deepEqual([refused.delivery, refused.phase, refused.reason, refused.evidence], ["not_sent", "blocked", "work_mode", "dom"]);
  assert.equal(f.clicks, 0);
});

// A jsdom page that runs the real chatDom. No real page, account or model turn is used.
// Stay sits at x 100 and Continue in Work at x 300, so a click lands on what its point hits.
async function handoffPage(t, { cdp = true, closes = true, url = "https://chatgpt.com/", card = false } = {}) {
  const counts = { stay: 0, work: 0, keys: 0, inserts: 0, mouse: 0 };
  const handoff = `<div data-testid="handoff"><button id="stay">Chat에 머무르기 24</button><button id="work">Work에서 계속하기 <kbd>⏎</kbd></button></div>`;
  const { window } = new JSDOM(`<!doctype html><body><main>${card ? handoff : ""}</main>`
    + `<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button">s</button></form></body>`, { url });
  t.after(() => window.close());
  const document = window.document;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, top: 0, left: { stay: 100, work: 300 }[this.id] ?? 0 };
  };
  document.elementFromPoint = x => (x >= 300 && x < 310 ? document.querySelector("#work") : x >= 100 && x < 110 ? document.querySelector("#stay") : x >= 0 && x < 10 ? document.querySelector('[data-testid="send-button"]') : null) ?? document.body;
  const composer = document.querySelector("#prompt-textarea");
  document.execCommand = (command, _ui, text) => { composer.textContent = command === "insertText" ? text : ""; return true; };
  // Sending shows the turn and then the handoff card, as after a connector request.
  document.querySelector('[data-testid="send-button"]').addEventListener("click", () => {
    window.history.pushState({}, "", "/c/00000000-0000-4000-8000-000000000001");
    const turn = document.createElement("div");
    turn.setAttribute("data-message-author-role", "user");
    turn.textContent = composer.textContent;
    composer.textContent = "";
    document.querySelector("main").replaceChildren(turn);
    document.querySelector("main").insertAdjacentHTML("beforeend", handoff);
  });
  const page = {
    url: () => window.location.href,
    load: async () => {},
    focus: () => {},
    insertText: text => { counts.inserts++; composer.textContent = text; },
    async evaluate(fn, args) {
      const globals = { document, location: window.location, getComputedStyle: window.getComputedStyle, Node: window.Node };
      const saved = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
      Object.assign(globalThis, globals);
      try { return fn(args); } finally { Object.assign(globalThis, saved); }
    },
  };
  if (cdp) page.cdp = { attach() {}, isAttached: () => true, on() {}, async sendCommand(method, params) {
    if (method === "Input.dispatchKeyEvent" || method === "Input.insertText") counts.keys++;
    if (method !== "Input.dispatchMouseEvent") return {};
    counts.mouse++;
    if (params.type !== "mouseReleased") return {};
    const target = document.elementFromPoint(params.x, params.y);
    if (target.getAttribute("data-testid") === "send-button") target.click();
    if (target.id === "work") counts.work++;
    if (target.id === "stay") {
      counts.stay++;
      if (closes) document.querySelector('[data-testid="handoff"]').remove();
    }
    return {};
  } };
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const lease = await acquireHostLease(home);
  const host = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, clock: { now: () => 0, sleep: async () => {} } });
  return { host, counts };
}

test("the handoff card gets one trusted Stay click and the job goes on in Chat", async t => {
  const { host, counts } = await handoffPage(t);
  assert.equal((await host.submit(request)).delivery, "host_acknowledged");
  const observed = await host.observe("job");
  assert.deepEqual([observed.phase, observed.reason, observed.chatUrl], ["unknown", undefined, conversation]);
  assert.deepEqual(counts, { stay: 1, work: 0, keys: 0, inserts: 0, mouse: 5 });
});

test("a card that stays after the Stay click blocks the job and is never clicked again", async t => {
  const { host, counts } = await handoffPage(t, { closes: false });
  await host.submit(request);
  for (let i = 0; i < 3; i++) {
    const observed = await host.observe("job");
    assert.deepEqual([observed.phase, observed.reason], ["blocked", "chat_work_handoff"]);
  }
  assert.deepEqual(counts, { stay: 1, work: 0, keys: 0, inserts: 0, mouse: 5 });
});

test("without CDP the handoff card is only reported", async t => {
  const { host, counts } = await handoffPage(t, { cdp: false });
  await host.submit(request);
  const observed = await host.observe("job");
  assert.deepEqual([observed.phase, observed.reason], ["blocked", "chat_work_handoff"]);
  assert.deepEqual(counts, { stay: 0, work: 0, keys: 0, inserts: 1, mouse: 0 });
});

test("a visible handoff card stops every input before the draft is typed", async t => {
  const { host, counts } = await handoffPage(t, { url: conversation, card: true });
  const refused = await host.submit({ ...request, session: { mode: "continue", chatUrl: conversation } });
  assert.deepEqual([refused.delivery, refused.phase, refused.reason], ["not_sent", "blocked", "chat_work_handoff"]);
  assert.deepEqual(counts, { stay: 0, work: 0, keys: 0, inserts: 0, mouse: 0 });
});

test("a trusted send inserts in the page and presses the one send point once", async t => {
  const f = await harness(t);
  f.useCdp();
  f.sample({ phase: "running", markerObserved: true });
  const host = f.make(f.lease);
  assert.equal((await host.submit(request)).delivery, "host_acknowledged");
  await host.submit(request);
  assert.deepEqual(f.input, [["Input.dispatchMouseEvent", "mouseMoved"], ["Input.dispatchMouseEvent", "mousePressed"],
    ["Input.dispatchMouseEvent", "mouseReleased"]]);
  // Text never goes through page.insertText or CDP Input.insertText.
  assert.equal(f.draft, undefined);
  assert.equal(f.clicks, 0);
});

test("a rejected draft or a missing send point presses nothing", async t => {
  const f = await harness(t);
  f.useCdp();
  f.prepare({ ready: false, clicked: false, phase: "unknown" });
  const rejected = await f.make(f.lease).submit(request);
  assert.deepEqual([rejected.delivery, rejected.phase], ["not_sent", "unknown"]);
  assert.deepEqual(f.input, []);
});

test("a send button drawn after the draft gets the one press; one that never comes leaves no draft", async t => {
  const late = await harness(t);
  late.useCdp();
  late.prepare({ ready: false, clicked: false, phase: "unknown", inserted: true });
  let sleeps = 0;
  late.onSleep(() => { if (++sleeps === 2) late.confirm({ point: { x: 25, y: 35 } }); });
  late.sample({ phase: "running", markerObserved: true });
  const sent = await late.make(late.lease, { clock: late.clock, readinessMs: 1_000 }).submit(request);
  assert.equal(sent.delivery, "host_acknowledged");
  assert.equal(late.presses(), 1);
  assert.deepEqual(late.actions.slice(0, 4), ["focus", "prepare", "confirm", "confirm"]);
  assert.ok(!late.actions.includes("clear"));

  const never = await harness(t);
  never.useCdp();
  never.prepare({ ready: false, clicked: false, phase: "unknown", inserted: true });
  const dropped = await never.make(never.lease, { clock: never.clock, readinessMs: 1_000 }).submit(request);
  assert.deepEqual([dropped.delivery, dropped.phase], ["not_sent", "unknown"]);
  assert.deepEqual(never.input, []);
  assert.equal(never.actions.filter(action => action === "clear").length, 1);
  assert.equal(never.actions.at(-1), "clear");
  assert.ok(never.clock.at <= 1_000);
});

test("a send button that moves after the draft gets the one press only where it holds; one that never holds leaves no draft", async t => {
  const moved = await harness(t);
  moved.useCdp();
  // The composer slides down once after the draft, as ChatGPT's did on 2026-12-06.
  moved.confirm({ point: { x: 25, y: 85 } });
  moved.sample({ phase: "running", markerObserved: true });
  const sent = await moved.make(moved.lease, { clock: moved.clock, readinessMs: 1_000 }).submit(request);
  assert.equal(sent.delivery, "host_acknowledged");
  assert.equal(moved.presses(), 1);
  assert.deepEqual(moved.actions.slice(0, 5), ["focus", "prepare", "confirm", "confirm", "confirm"]);

  const moving = await harness(t);
  moving.useCdp();
  let y = 35;
  moving.onSleep(() => { y += 10; moving.confirm({ point: { x: 25, y } }); });
  const dropped = await moving.make(moving.lease, { clock: moving.clock, readinessMs: 1_000 }).submit(request);
  assert.deepEqual([dropped.delivery, dropped.phase], ["not_sent", "unknown"]);
  assert.deepEqual(moving.input, []);
  assert.equal(moving.actions.at(-1), "clear");

  // A never-shown view moves only on input: each settle read follows a hover, and the one press comes after them.
  const hidden = await harness(t);
  hidden.useCdp();
  hidden.onInput(type => { if (type === "mouseMoved") hidden.confirm({ point: { x: 25, y: 85 } }); });
  hidden.sample({ phase: "running", markerObserved: true });
  const shown = await hidden.make(hidden.lease, { clock: hidden.clock, readinessMs: 1_000, inputDrivenFrames: true }).submit(request);
  assert.equal(shown.delivery, "host_acknowledged");
  assert.deepEqual(hidden.input.map(([, type]) => type), ["mouseMoved", "mouseMoved", "mouseMoved", "mousePressed", "mouseReleased"]);
});

test("an unconfirmed trusted press is send_uncertain and never repeats across a restart", async t => {
  const f = await harness(t);
  f.useCdp();
  const host = f.make(f.lease, { clock: f.clock, readinessMs: 1_000 });
  assert.equal((await host.submit(request)).delivery, "send_uncertain");
  // One settle read of the send point, then the readiness time for the marker.
  assert.equal(f.clock.at, 1_150);
  f.failInput();
  assert.equal((await host.submit({ ...request, requestId: "lost" })).delivery, "send_uncertain");
  assert.equal(f.presses(), 2);
  await f.lease.release();
  const next = await acquireHostLease(f.home);
  const restarted = f.make(next);
  for (const requestId of ["job", "lost"]) assert.equal((await restarted.submit({ ...request, requestId })).delivery, "send_uncertain");
  assert.equal(f.presses(), 2);
  await next.release();
});

test("shipped JavaScript imports no Electron and npm installs no browser or native dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ["zod"]);
  for (const directory of [root, path.join(root, "legacy"), path.join(root, "legacy", "engine")]) {
    for (const file of await readdir(directory)) {
      if (!file.endsWith(".mjs")) continue;
      const filename = path.join(directory, file);
      assert.doesNotMatch(await readFile(filename, "utf8"), /["'](?:node:)?electron(?:\/[^"']*)?["']/);
      execFileSync(process.execPath, ["--check", filename]);
    }
  }
  await import("../legacy/index.mjs");
});

test("busy frontend reads snapshots without browser access or mutation", async t => {
  const f = await harness(t);
  const owner = f.make(f.lease);
  const busy = new ChatSessionService({home:f.home, lease:await acquireHostLease(f.home),
    pageFor() { assert.fail("busy client must not access a page"); }});
  assert.deepEqual(busy.status(), {host:false,reason:"chat_host_busy"});
  assert.equal(await busy.observe("absent"), null);
  assert.equal(await busy.readResult("absent"), null);
  const submitted = await owner.submit(request);
  assert.deepEqual(await busy.observe("job"), submitted);
  await assert.rejects(busy.submit(request), /CHAT_HOST_BUSY/);
  await assert.rejects(busy.stop("job"), /CHAT_HOST_BUSY/);
  f.sample({phase:"complete", markerObserved:true, result:"answer", chatUrl:conversation});
  assert.equal(await busy.readResult("job"), null);
  const done = await owner.observe("job");
  assert.deepEqual(await busy.observe("job"), done);
  assert.equal(await busy.readResult("job"), "answer");
  assert.equal(f.clicks, 1);
  assert.deepEqual(f.loads, ["https://chatgpt.com/"]);
  await f.lease.release();
});

test("a detached trusted transport attaches before preparing and clicks only once", async t => {
  const f = await harness(t);
  f.useCdp({ attached: false });
  f.sample({ phase: "running", markerObserved: true });
  const host = f.make(f.lease);
  assert.equal((await host.submit(request)).delivery, "host_acknowledged");
  assert.equal(f.attaches, 1);
  assert.equal(f.prepares, 1);
  assert.equal(f.presses(), 1);
  await host.submit(request);
  assert.equal(f.attaches, 1);
  assert.equal(f.presses(), 1);
});

test("a transport attach failure remains not_sent without preparing or dispatching", async t => {
  const f = await harness(t);
  f.useCdp({ attached: false, failAttach: true });
  const host = f.make(f.lease);
  const result = await host.submit(request);
  assert.deepEqual([result.delivery, result.phase], ["not_sent", "load_failed"]);
  assert.equal(f.prepares, 0);
  assert.deepEqual(f.input, []);
  assert.equal(f.attaches, 1);
  await f.lease.release();
  const next = await acquireHostLease(f.home);
  assert.equal((await f.make(next).submit(request)).delivery, "not_sent");
  assert.equal(f.attaches, 1);
  assert.deepEqual(f.input, []);
  await next.release();
});

test("a changed composer or destination at the final confirmation dispatches nothing", async t => {
  const f = await harness(t);
  f.useCdp();
  f.confirm({ clicked: false, phase: "unknown", reason: "connector_unconfirmed" });
  const result = await f.make(f.lease).submit(request);
  assert.deepEqual([result.delivery, result.reason], ["not_sent", "connector_unconfirmed"]);
  assert.equal(f.attaches, 0);
  assert.deepEqual(f.input, []);
});

test("a port that cannot attach gets no draft and an already attached port is reused", async t => {
  const f = await harness(t);
  f.useCdp({ attached: false, failAttach: true });
  const failed = await f.make(f.lease).submit(request);
  assert.deepEqual([failed.delivery, failed.phase], ["not_sent", "load_failed"]);
  assert.deepEqual(f.input, []);
  assert.equal(f.prepares, 0);
  const g = await harness(t);
  g.useCdp({ attached: true });
  g.sample({ phase: "running", markerObserved: true });
  assert.equal((await g.make(g.lease).submit(request)).delivery, "host_acknowledged");
  assert.equal(g.attaches, 0);
  assert.equal(g.presses(), 1);
});

for (const trigger of ["mouseMoved", "mousePressed"]) {
  for (const changed of ["navigation", "takeover"]) {
    test(`trusted click recheck stops after ${trigger} on ${changed} and never replays`, async t => {
      const f = await harness(t);
      f.useCdp();
      f.sample({ phase: "running", markerObserved: true });
      f.onInput(async type => {
        if (type !== trigger) return;
        assert.equal((await storedJob(f.home)).sendAttempts, trigger === "mouseMoved" ? 0 : 1);
        if (changed === "takeover") f.takeOver();
        else f.sample({ phase: "running", markerObserved: true }, "https://chatgpt.com/c/00000000-0000-4000-8000-000000000002");
      });
      const host = f.make(f.lease);
      const result = await host.submit(request);
      const sent = trigger === "mouseMoved" ? ["mouseMoved"] : ["mouseMoved", "mousePressed"];
      assert.deepEqual(f.input.map(([, type]) => type), sent);
      const delivery = trigger === "mouseMoved" ? "not_sent" : "send_uncertain";
      assert.equal(result.delivery, delivery);
      await f.lease.release();
      const lease = await acquireHostLease(f.home);
      const restarted = f.make(lease);
      assert.equal((await restarted.submit(request)).delivery, delivery);
      assert.deepEqual(f.input.map(([, type]) => type), sent);
      await lease.release();
    });
  }
}

test("a target change during persistence stops the press and clears the unused send attempt", async t => {
  const f = await harness(t);
  f.useCdp();
  f.reply("confirm", async () => {
    const { sendAttempts } = await storedJob(f.home);
    return sendAttempts === 0 ? { point: { x: 25, y: 35 } } : { point: { x: 50, y: 35 } };
  });
  const host = f.make(f.lease);
  assert.equal((await host.submit(request)).delivery, "not_sent");
  assert.deepEqual(f.input.map(([, type]) => type), ["mouseMoved"]);
  assert.equal((await storedJob(f.home)).sendAttempts, 0);
  assert.equal((await host.submit(request)).delivery, "not_sent");
  assert.equal(f.presses(), 0);
  await f.lease.release();
});

test("a host restart before the mouse press keeps the request reserved without claiming a possible send", async t => {
  const f = await harness(t);
  f.useCdp();
  const directory = path.join(f.home, "chat-jobs-v1");
  let file, interrupted;
  f.onInput(async type => {
    if (type === "mouseMoved") {
      file = path.join(directory, (await readdir(directory)).find(name => name.endsWith(".json")));
      interrupted = await readFile(file, "utf8");
      f.takeOver();
    }
  });
  await f.make(f.lease).submit(request);
  await f.lease.release();
  assert.equal(JSON.parse(interrupted).delivery, "sending");
  await writeFile(file, interrupted);
  const lease = await acquireHostLease(f.home);
  assert.equal((await f.make(lease).submit(request)).delivery, "not_sent");
  assert.equal((await storedJob(f.home)).submissionFinished, true);
  assert.equal(f.presses(), 0);
  await lease.release();
});

test("G2 evidence journals a single send and a fresh lease observation, including duplicate markers", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  const snapshot = async () => {
    const directory = path.join(f.home, "chat-jobs-v1");
    const file = (await readdir(directory)).find(name => name.endsWith(".json"));
    return JSON.parse(await readFile(path.join(directory, file), "utf8"));
  };
  await host.submit(request);
  await host.submit(request);
  assert.equal((await snapshot()).sendAttempts, 1);
  f.sample({ phase: "running", markerObserved: true, markerCount: 1, chatUrl: conversation });
  await host.observe("job");
  const before = await snapshot();
  assert.equal(before.markerCount, 1);
  assert.equal(before.observationCount, 1);
  assert.deepEqual(before.approvalHistory, []);
  await f.lease.release();
  const next = await acquireHostLease(f.home);
  const restarted = f.make(next);
  f.sample({ phase: "complete", markerObserved: true, markerCount: 2, result: "answer", chatUrl: conversation });
  const duplicate = await restarted.observe("job");
  assert.equal(duplicate.phase, "failed");
  assert.equal(duplicate.reason, "duplicate_marker");
  assert.equal(await restarted.readResult("job"), null);
  assert.equal(await restarted.readResultEvidence("job"), null);
  const after = await snapshot();
  assert.equal(after.sendAttempts, 1);
  assert.equal(after.markerCount, 2);
  assert.ok(after.observedGeneration > before.observedGeneration);
  f.sample({ phase: "complete", markerObserved: true, markerCount: 1, result: "untrusted later answer", chatUrl: conversation });
  assert.equal((await restarted.observe("job")).reason, "duplicate_marker");
  assert.equal((await restarted.submit(request)).reason, "duplicate_marker");
  assert.equal(await restarted.readResult("job"), null);
  await next.release();
  const last = await acquireHostLease(f.home);
  const final = f.make(last);
  assert.equal((await final.observe("job")).reason, "duplicate_marker");
  assert.equal(await final.readResult("job"), null);
  assert.equal((await final.stop("job")).reason, "duplicate_marker");
  assert.equal(f.clicks, 1);
  await last.release();
});

// The review counterexamples: duplicate markers seen by a non-observe step must survive a redraw and a restart.
const duplicate = { phase: "failed", reason: "duplicate_marker", markerObserved: true, markerCount: 2, ready: false, clicked: false, state: "ambiguous" };
const storedJob = async home => {
  const directory = path.join(home, "chat-jobs-v1");
  return JSON.parse(await readFile(path.join(directory, (await readdir(directory)).find(name => name.endsWith(".json"))), "utf8"));
};
async function assertDuplicateAfterRestart(f, lease) {
  assert.equal((await storedJob(f.home)).markerCount, 2);
  await lease.release();
  const next = await acquireHostLease(f.home);
  const restarted = f.make(next);
  // The redraw now shows one marker and a finished answer; it must stay refused.
  f.sample({ phase: "complete", markerObserved: true, markerCount: 1, result: "ambiguous answer", chatUrl: conversation });
  for (const observed of [await restarted.observe("job"), await restarted.submit(request), await restarted.observe("job")]) {
    assert.deepEqual([observed.phase, observed.reason], ["failed", "duplicate_marker"]);
  }
  assert.equal(await restarted.readResult("job"), null);
  assert.equal(await restarted.readResultEvidence("job"), null);
  await next.release();
}

test("duplicate markers seen while a trusted send is accepted fail the job durably", async t => {
  const f = await harness(t);
  f.useCdp();
  f.reply("observe", () => duplicate);
  const sent = await f.make(f.lease).submit(request);
  assert.deepEqual([sent.delivery, sent.phase, sent.reason], ["host_acknowledged", "failed", "duplicate_marker"]);
  f.reply("observe", undefined);
  await assertDuplicateAfterRestart(f, f.lease);
  assert.equal(f.presses(), 1);
});

test("duplicate markers seen while a Stay click is revalidated fail the job and keep an attempted press", async t => {
  // Evaluate calls on the Stay path: 1 sample, 2 confirm, 3 before press, 4 before release, 5 chat_mode.
  for (const [at, presses] of [[3, 0], [4, 1], [5, 1]]) {
    const f = await harness(t);
    await f.make(f.lease).submit(request);
    f.useCdp();
    let calls = 0;
    const handoff = () => ++calls >= at ? duplicate : { phase: "blocked", reason: "chat_work_handoff", markerObserved: true, markerCount: 1,
      stay: { x: 1, y: 2 }, handoffId: "h", chatUrl: conversation };
    f.sample({ phase: "unknown" });
    f.reply("observe", handoff);
    f.reply("chat_mode", handoff);
    const observed = await f.make(f.lease).observe("job");
    assert.deepEqual([observed.phase, observed.reason], ["failed", "duplicate_marker"], `at ${at}`);
    assert.equal(f.presses(), presses, `at ${at}`);
    assert.equal((await storedJob(f.home)).stayClicked, presses ? true : undefined, `at ${at}`);
    f.reply("observe", undefined);
    f.reply("chat_mode", undefined);
    await assertDuplicateAfterRestart(f, f.lease);
    assert.equal(f.presses(), presses, `at ${at}`);
  }
});

test("duplicate markers seen by the Stop action fail the job durably", async t => {
  const f = await harness(t);
  const host = f.make(f.lease);
  await host.submit(request);
  f.sample({ phase: "running", markerObserved: true, markerCount: 1, chatUrl: conversation });
  assert.equal((await host.observe("job")).phase, "running");
  f.reply("stop", () => duplicate);
  const stopped = await host.stop("job");
  assert.deepEqual([stopped.phase, stopped.reason], ["failed", "duplicate_marker"]);
  f.reply("stop", undefined);
  await assertDuplicateAfterRestart(f, f.lease);
});

test("duplicate markers seen by a send-point settle read fail the job durably and press nothing", async t => {
  for (const at of [1, SETTLE_READS]) {
    const f = await harness(t);
    f.useCdp();
    let reads = 0;
    // Before `at` the send point keeps moving; the read at `at` sees two markers.
    f.reply("confirm", () => ++reads >= at ? duplicate : { point: { x: 25, y: 35 + reads * 10 } });
    const result = await f.make(f.lease, { clock: f.clock }).submit(request);
    assert.deepEqual([result.delivery, result.phase, result.reason], ["not_sent", "failed", "duplicate_marker"], `at ${at}`);
    assert.equal(f.presses(), 0);
    f.reply("confirm", undefined);
    await assertDuplicateAfterRestart(f, f.lease);
  }
});

test("a send point that moves after it held and after the journal write is never pressed", async t => {
  const f = await harness(t);
  f.useCdp();
  let reads = 0;
  // The settle read agrees with the prepared point; the confirmation after the durable write does not.
  f.reply("confirm", () => ({ point: { x: 25, y: ++reads === 1 ? 35 : 85 } }));
  const result = await f.make(f.lease, { clock: f.clock }).submit(request);
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.presses(), 0);
  assert.equal(f.actions.at(-1), "clear");
  assert.equal((await storedJob(f.home)).sendAttempts, 0);
});
