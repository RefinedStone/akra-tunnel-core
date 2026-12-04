import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

// Synthetic approval cards shaped like the codex-chatgpt-web fixture. No real page or account is used.
// The Korean wording is a guess until it is checked on a real Korean UI.
const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const labels = {
  en: { ask: app => `Allow ChatGPT to use ${app}?`, once: "Allow once", always: "Always allow", deny: "Deny" },
  ko: { ask: app => `ChatGPT가 ${app}을 사용하도록 허용하시겠습니까?`, once: "한 번 허용", always: "항상 허용", deny: "거부" },
};
const card = (lang = "en", { app = "Akra Tunnel", extra = "" } = {}) => {
  const l = labels[lang];
  return `<div data-card><div role="alert"><p>${l.ask(app)}</p><p>ChatGPT will call ${app}'s Run command tool.</p></div>
    <button>${l.always}</button><button>${l.deny}</button><div><button>${l.once}</button><button aria-label="Approval options">v</button></div>${extra}</div>`;
};
const userTurn = marker => `<div data-message-author-role="user">${marker}\n\nfixture</div>`;
const stopButton = `<button data-testid="stop-button">x</button>`;

function browser() {
  const { window } = new JSDOM(`<!doctype html><body></body>`, { url: conversation });
  const document = window.document;
  const all = () => [...document.querySelectorAll("*")];
  // jsdom has no layout. Each element gets its own 10px column, so a point hits exactly one element.
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, left: all().indexOf(this) * 10, top: 0 };
  };
  document.elementFromPoint = x => all()[Math.floor(x / 10)] ?? null;
  const clicks = [];
  document.addEventListener("click", event => {
    const button = event.target.closest("button");
    if (!button || button.getAttribute("data-testid") === "send-button") return;
    clicks.push(button.textContent);
    if ([labels.en.once, labels.en.deny, labels.ko.once, labels.ko.deny].includes(button.textContent)) button.closest("[data-card]")?.remove();
  });
  const evaluate = (fn, args) => {
    const globals = { document, location: window.location, getComputedStyle: window.getComputedStyle, Node: window.Node };
    const saved = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
    Object.assign(globalThis, globals);
    try { return fn(args); } finally { Object.assign(globalThis, saved); }
  };
  return { window, document, clicks, evaluate, body(html) { document.body.innerHTML = html; } };
}

const observe = (b, marker) => b.evaluate(chatDom, { action: "observe", marker, expectedUrl: conversation });

test("only a visible card of the current turn is an approval, in English and Korean", () => {
  const marker = "[akra-chat:fixture]";
  const b = browser();
  for (const lang of ["en", "ko"]) {
    b.body(`<main>${userTurn(marker)}<div data-message-author-role="assistant">${card(lang)}</div></main>`);
    const seen = observe(b, marker);
    assert.deepEqual([seen.phase, seen.reason, seen.approval.app, seen.approval.tool], ["blocked", "approval", "Akra Tunnel", "Run command"]);
    assert.equal(seen.approval.details, "ChatGPT will call Akra Tunnel's Run command tool.");
    // The same card keeps its id; a new card element gets a new one.
    assert.equal(observe(b, marker).approval.id, seen.approval.id);
    b.body(`<main>${userTurn(marker)}<div data-message-author-role="assistant">${card(lang)}</div></main>`);
    assert.notEqual(observe(b, marker).approval.id, seen.approval.id);
  }
  const ignored = [
    `<div data-message-author-role="user">old</div>${card()}${userTurn(marker)}`,
    `${userTurn(marker)}<div data-message-author-role="assistant"><div class="markdown">${card()}</div></div>`,
    `${userTurn(marker)}<div data-user-message-bubble>${card()}</div>`,
    `${userTurn(marker)}<div hidden>${card()}</div>`,
    `${userTurn(marker)}<div aria-hidden="true">${card()}</div>`,
    `${userTurn(marker)}${card().replace('role="alert"', 'role="alert" style="display:none"')}`,
    `${userTurn(marker)}<div role="alert">Something went wrong</div>`,
    `${userTurn(marker)}<p>Allow ChatGPT to use Akra Tunnel?</p>`,
  ];
  for (const html of ignored) {
    b.body(`<main>${html}</main>`);
    assert.equal(observe(b, marker).approval, undefined, html);
  }
  assert.deepEqual(b.clicks, []);
});

async function harness(t, { cdp = true, approvalMs = 60_000 } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-approval-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const lease = await acquireHostLease(home);
  const b = browser();
  b.body(`<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button">s</button></form>`);
  let marker;
  // Exercise the actual trusted-send bootstrap before the approval scenario.
  b.document.execCommand = (command, _ui, text) => {
    const editor = b.document.querySelector("#prompt-textarea");
    if (command === "insertText") { editor.textContent = text; marker = text.split("\n")[0]; }
    else if (command === "delete") editor.replaceChildren();
    return true;
  };
  b.document.querySelector('[data-testid="send-button"]').addEventListener("click", () => {
    const main = b.document.createElement("main");
    main.innerHTML = userTurn(marker);
    b.document.body.prepend(main);
    b.document.querySelector("#prompt-textarea").replaceChildren();
  });
  const commands = [], events = [];
  const clock = { at: 0, now: () => clock.at, async sleep(ms) { clock.at += ms; onSleep(); } };
  let onSleep = () => {}, afterTarget = () => {}, afterPress = () => {}, active = true, observeFailures = 0, attachFailure = false;
  const page = {
    url: () => b.window.location.href,
    assertActive() { if (!active) throw new Error("TAKEOVER"); },
    load: async () => {},
    focus: () => {},
    insertText(text) { marker = text.split("\n")[0]; b.document.querySelector("#prompt-textarea").textContent = text; },
    evaluate: async (fn, args) => {
      if (args.action === "observe" && observeFailures-- > 0) throw new Error("RENDERER_UNAVAILABLE");
      const result = b.evaluate(fn, args);
      if (args.action === "approve" && result.state === "ready") {
        const callback = afterTarget; afterTarget = () => {}; callback();
      }
      return result;
    },
    ...(cdp ? { cdp: {
      attached: false,
      attach() { if (attachFailure) throw new Error("CDP_ATTACH_FAILED"); this.attached = true; },
      isAttached() { return this.attached; },
      async sendCommand(method, params) {
        assert.equal(this.attached, true);
        commands.push(method);
        events.push(params.type);
        if (params.type === "mousePressed") { const callback = afterPress; afterPress = () => {}; callback(); }
        // A press and a release on the same point make one click.
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") b.document.elementFromPoint(params.x, params.y).click();
      },
      on() {},
    } } : {}),
  };
  const make = current => new ChatSessionService({ home, lease: current, pageFor: () => page, readinessMs: 0, settleMs: 0, clock, approvalMs });
  const host = make(lease);
  assert.equal((await host.submit({ requestId: "job", session: { mode: "continue", chatUrl: conversation }, instruction: "fixture", maxResumes: 0 })).delivery, "host_acknowledged");
  // Approval tests begin after send and exercise a fresh detached transport.
  commands.length = 0; events.length = 0;
  if (page.cdp) page.cdp.attached = false;
  const turn = html => b.body(`<main>${userTurn(marker)}<div data-message-author-role="assistant">${html}</div></main>`);
  return { home, host, b, clock, commands, events, turn, lease, make,
    afterTarget(callback) { afterTarget = callback; }, afterPress(callback) { afterPress = callback; },
    navigate(url) { b.window.history.replaceState(null, "", url); }, takeOver() { active = false; },
    failObservations(count = 1) { observeFailures = count; }, failAttach(value) { attachFailure = value; },
    onSleep(callback) { onSleep = callback; } };
}

test("allow_once clicks Allow once exactly once and confirms the card is gone", async t => {
  const f = await harness(t);
  f.turn(card());
  const seen = await f.host.observe("job");
  assert.deepEqual([seen.phase, seen.reason, seen.approval.app], ["blocked", "approval", "Akra Tunnel"]);
  // Card text is never written to the job file.
  for (const file of await readdir(path.join(f.home, "chat-jobs-v1"))) {
    assert.doesNotMatch(await readFile(path.join(f.home, "chat-jobs-v1", file), "utf8"), /Akra Tunnel|Run command/);
  }
  const resolved = await f.host.resolveApproval("job", { cardId: seen.approval.id, decision: "allow_once" });
  assert.deepEqual([resolved.clicked, resolved.reason], [true, undefined]);
  assert.deepEqual(f.b.clicks, ["Allow once"]);
  assert.deepEqual(f.commands, ["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]);
  const again = await f.host.resolveApproval("job", { cardId: seen.approval.id, decision: "allow_once" });
  assert.deepEqual([again.clicked, again.reason], [false, "approval_changed"]);
  assert.deepEqual(f.b.clicks, ["Allow once"]);
});

test("deny clicks Deny, and the Korean labels work the same way", async t => {
  const f = await harness(t);
  f.turn(card("ko"));
  const seen = await f.host.observe("job");
  assert.equal((await f.host.resolveApproval("job", { cardId: seen.approval.id, decision: "deny" })).clicked, true);
  assert.deepEqual(f.b.clicks, ["거부"]);
});

test("a card that stays after the click is never clicked again", async t => {
  const f = await harness(t);
  f.turn(card());
  // The page ignores this click.
  f.b.document.addEventListener("click", event => event.stopImmediatePropagation(), { capture: true });
  const id = (await f.host.observe("job")).approval.id;
  const first = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([first.clicked, first.reason], [true, "approval_unconfirmed"]);
  const second = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([second.clicked, second.reason], [false, "approval_repeated"]);
  assert.deepEqual(f.commands.length, 2);
});

test("no click while Stop is visible; after the decision time nothing is clicked and the job stays blocked", async t => {
  const f = await harness(t, { approvalMs: 1_000 });
  f.turn(card() + stopButton);
  const id = (await f.host.observe("job")).approval.id;
  const late = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([late.clicked, late.reason, late.observation.phase], [false, "approval_timeout", "blocked"]);
  assert.deepEqual([f.b.clicks, f.commands], [[], []]);
  assert.deepEqual([(await f.host.observe("job")).phase, (await f.host.observe("job")).reason], ["blocked", "approval"]);
});

test("a blocked Stop that cannot click permanently cancels approvals across restart", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  const stopped = await f.host.stop("job");
  assert.equal(stopped.phase, "blocked");
  assert.equal(stopped.approvalCancelled, true);
  await f.lease.release();
  const lease = await acquireHostLease(f.home);
  try {
    const restarted = f.make(lease);
    assert.equal((await restarted.observe("job")).approvalCancelled, true);
    for (const decision of ["allow_once", "deny"]) {
      const result = await restarted.resolveApproval("job", { cardId: id, decision });
      assert.deepEqual([result.clicked, result.reason], [false, "approval_cancelled"]);
    }
    assert.deepEqual([f.b.clicks, f.commands], [[], []]);
  } finally { await lease.release(); }
});

test("explicit cancellation persists even without touching Stop", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  assert.equal(await f.host.cancelApproval("job"), true);
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([result.clicked, result.reason], [false, "approval_cancelled"]);
  assert.deepEqual([f.b.clicks, f.commands], [[], []]);
  await f.lease.release();
});

test("a click waits until Stop disappears", async t => {
  const f = await harness(t);
  f.turn(card() + stopButton);
  const id = (await f.host.observe("job")).approval.id;
  f.onSleep(() => { f.b.document.querySelector('[data-testid="stop-button"]')?.remove(); });
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).clicked, true);
  assert.deepEqual(f.b.clicks, ["Allow once"]);
});

test("a changed card, duplicate buttons, missing CDP or an expired decision click nothing", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  // Another tool call's card replaced it before the decision arrived.
  f.turn(card());
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "approval_changed");
  f.turn(card("en", { extra: "<button>Allow once</button>" }));
  const doubled = (await f.host.observe("job")).approval.id;
  assert.equal((await f.host.resolveApproval("job", { cardId: doubled, decision: "allow_once" })).reason, "approval_ambiguous");
  f.turn(card());
  const fresh = (await f.host.observe("job")).approval.id;
  f.clock.at += 60_000;
  assert.equal((await f.host.resolveApproval("job", { cardId: fresh, decision: "allow_once" })).reason, "approval_timeout");
  assert.deepEqual([f.b.clicks, f.commands], [[], []]);
  assert.throws(() => f.host.resolveApproval("job", { cardId: fresh, decision: "always_allow" }), /CHAT_REQUEST_INVALID/);

  const g = await harness(t, { cdp: false });
  g.turn(card());
  const seen = await g.host.observe("job");
  assert.equal((await g.host.resolveApproval("job", { cardId: seen.approval.id, decision: "allow_once" })).reason, "cdp_unavailable");
  assert.deepEqual(g.b.clicks, []);
});

test("failed observations and restart preserve the same card's dispatched decision", async t => {
  const f = await harness(t);
  f.turn(card());
  f.b.document.addEventListener("click", event => event.stopImmediatePropagation(), { capture: true });
  const id = (await f.host.observe("job")).approval.id;
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "approval_unconfirmed");
  f.failObservations();
  assert.equal((await f.host.observe("job")).phase, "load_failed");
  await f.lease.release();
  const lease = await acquireHostLease(f.home);
  const restarted = f.make(lease);
  assert.equal((await restarted.observe("job")).approval.id, id);
  assert.equal((await restarted.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "approval_repeated");
  assert.equal(f.commands.length, 2);
  await lease.release();
});

test("an absent card keeps its original decision deadline when the same element returns", async t => {
  const f = await harness(t, { approvalMs: 1000 });
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  const original = f.b.document.querySelector("[data-card]");
  const container = original.parentElement;
  original.remove();
  await f.host.observe("job");
  f.clock.at += 1000;
  container.append(original);
  assert.equal((await f.host.observe("job")).approval.id, id);
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "deny" })).reason, "approval_timeout");
  assert.deepEqual(f.commands, []);
});

test("a previously dispatched card cannot be clicked again after a different card was observed", async t => {
  const f = await harness(t);
  f.turn(card());
  f.b.document.addEventListener("click", event => event.stopImmediatePropagation(), { capture: true });
  const first = f.b.document.querySelector("[data-card]");
  const firstId = (await f.host.observe("job")).approval.id;
  await f.host.resolveApproval("job", { cardId: firstId, decision: "deny" });
  f.turn(card("en", { app: "Another fixture app" }));
  const secondId = (await f.host.observe("job")).approval.id;
  assert.notEqual(secondId, firstId);
  f.b.document.querySelector("[data-card]").replaceWith(first);
  assert.equal((await f.host.observe("job")).approval.id, firstId);
  assert.equal((await f.host.resolveApproval("job", { cardId: firstId, decision: "deny" })).reason, "approval_repeated");
  assert.equal(f.commands.length, 2);
});

test("CDP attach failure dispatches nothing and does not consume the approval decision", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.failAttach(true);
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "cdp_unavailable");
  assert.deepEqual(f.commands, []);
  f.failAttach(false);
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).clicked, true);
  assert.deepEqual(f.b.clicks, ["Allow once"]);
});

const anotherConversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000002";

test("approval recheck refuses a page already moved away from the observed conversation", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.navigate(anotherConversation);
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "approval_changed");
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.b.clicks, []);
});

test("approval recheck refuses navigation after its target snapshot before dispatch", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterTarget(() => f.navigate(anotherConversation));
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "approval_changed");
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.b.clicks, []);
  f.navigate(conversation);
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).clicked, true);
  assert.deepEqual(f.b.clicks, ["Allow once"]);
});

test("approval recheck refuses a replacement card at the same coordinates", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterTarget(() => f.turn(card("en", { app: "Another fixture app" })));
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.equal(result.clicked, false);
  assert.equal(result.reason, "approval_changed");
  assert.deepEqual(f.commands, []);
  assert.deepEqual(f.b.clicks, []);
});

test("approval recheck never releases a press into a different conversation", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterPress(() => f.navigate(anotherConversation));
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.equal(result.reason, "approval_unconfirmed");
  assert.deepEqual(f.events, ["mousePressed"]);
  assert.deepEqual(f.b.clicks, []);
  f.navigate(conversation);
  await f.lease.release();
  const lease = await acquireHostLease(f.home);
  const restarted = f.make(lease);
  assert.equal((await restarted.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "approval_repeated");
  assert.deepEqual(f.events, ["mousePressed"]);
  await lease.release();
});

test("approval recheck honors takeover after sampling without dispatching", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterTarget(() => f.takeOver());
  await assert.rejects(f.host.resolveApproval("job", { cardId: id, decision: "allow_once" }), /TAKEOVER/);
  assert.deepEqual(f.commands, []);
});


// Reusing an alert node must never reuse consent for different request content.
function changeApprovalContent(b, field) {
  const alert = b.document.querySelector('[role="alert"]');
  const [ask, details] = alert.querySelectorAll("p");
  if (field === "app") ask.textContent = labels.en.ask("Another fixture app");
  else if (field === "tool") details.textContent = "ChatGPT will call Akra Tunnel's Delete item tool.";
  else details.textContent += ' Arguments: {"path":"fixture-content.txt"}';
  return alert;
}

for (const field of ["app", "tool", "details"]) {
  test("approval content change in " + field + " invalidates consent on the same alert node", async t => {
    const f = await harness(t);
    f.turn(card());
    const alert = f.b.document.querySelector('[role="alert"]');
    const first = (await f.host.observe("job")).approval;
    assert.equal(changeApprovalContent(f.b, field), alert);
    const stale = await f.host.resolveApproval("job", { cardId: first.id, decision: "allow_once" });
    assert.deepEqual([stale.clicked, stale.reason], [false, "approval_changed"]);
    assert.deepEqual([f.commands, f.b.clicks], [[], []]);
    const next = (await f.host.observe("job")).approval;
    assert.notEqual(next.id, first.id);
    assert.equal((await f.host.observe("job")).approval.id, next.id);
    assert.equal((await f.host.resolveApproval("job", { cardId: next.id, decision: "allow_once" })).clicked, true);
    assert.deepEqual(f.b.clicks, ["Allow once"]);
  });
}

test("approval identity remains stable when only normalized presentation changes", () => {
  const b = browser(), marker = "[akra-chat:content-fixture]";
  b.body("<main>" + userTurn(marker) + card() + "</main>");
  const first = observe(b, marker).approval;
  const [ask, details] = b.document.querySelectorAll('[role="alert"] p');
  ask.innerHTML = "<strong>Allow ChatGPT to use</strong>  Akra Tunnel?";
  details.textContent = " ChatGPT   will call Akra Tunnel's Run command tool. ";
  assert.deepEqual(observe(b, marker).approval, first);
});

test("approval content change starts a separate deadline after the old request expired", async t => {
  const f = await harness(t, { approvalMs: 1000 });
  f.turn(card());
  const first = (await f.host.observe("job")).approval;
  f.clock.at += 1000;
  changeApprovalContent(f.b, "details");
  const next = (await f.host.observe("job")).approval;
  assert.notEqual(next.id, first.id);
  assert.equal((await f.host.resolveApproval("job", { cardId: first.id, decision: "deny" })).reason, "approval_changed");
  f.clock.at += 999;
  assert.equal((await f.host.resolveApproval("job", { cardId: next.id, decision: "deny" })).clicked, true);
  assert.deepEqual(f.b.clicks, ["Deny"]);
});

test("approval content change gets its own click journal and preserves it after failure and restart", async t => {
  const f = await harness(t);
  f.turn(card());
  f.b.document.addEventListener("click", event => event.stopImmediatePropagation(), { capture: true });
  const first = (await f.host.observe("job")).approval;
  assert.equal((await f.host.resolveApproval("job", { cardId: first.id, decision: "allow_once" })).reason, "approval_unconfirmed");
  changeApprovalContent(f.b, "tool");
  const next = (await f.host.observe("job")).approval;
  assert.notEqual(next.id, first.id);
  assert.equal((await f.host.resolveApproval("job", { cardId: next.id, decision: "deny" })).reason, "approval_unconfirmed");
  assert.equal(f.commands.length, 4);
  const updatedCard = f.b.document.querySelector("[data-card]");
  f.turn(card("en", { app: "Third fixture app" }));
  await f.host.observe("job");
  f.b.document.querySelector("[data-card]").replaceWith(updatedCard);
  f.failObservations();
  assert.equal((await f.host.observe("job")).phase, "load_failed");
  await f.lease.release();
  const lease = await acquireHostLease(f.home);
  const restarted = f.make(lease);
  assert.equal((await restarted.observe("job")).approval.id, next.id);
  assert.equal((await restarted.resolveApproval("job", { cardId: next.id, decision: "deny" })).reason, "approval_repeated");
  assert.equal(f.commands.length, 4);
  await lease.release();
});

test("approval content change after the target snapshot stops both mouse events", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterTarget(() => changeApprovalContent(f.b, "details"));
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([result.clicked, result.reason], [false, "approval_changed"]);
  assert.deepEqual([f.events, f.b.clicks], [[], []]);
});

test("approval content change after mousePressed stops the release and any replay", async t => {
  const f = await harness(t);
  f.turn(card());
  const id = (await f.host.observe("job")).approval.id;
  f.afterPress(() => changeApprovalContent(f.b, "details"));
  const result = await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" });
  assert.deepEqual([result.clicked, result.reason], [true, "approval_unconfirmed"]);
  assert.deepEqual(f.events, ["mousePressed"]);
  assert.deepEqual(f.b.clicks, []);
  assert.equal((await f.host.resolveApproval("job", { cardId: id, decision: "allow_once" })).reason, "approval_repeated");
  assert.deepEqual(f.events, ["mousePressed"]);
  assert.notEqual((await f.host.observe("job")).approval.id, id);
});
