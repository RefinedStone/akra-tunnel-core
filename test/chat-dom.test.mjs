import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";

// Synthetic fixtures shaped like the ChatGPT DOM. No real page or account is used.
const marker = "[akra-chat:fixture]";
const home = "https://chatgpt.com/";
const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const composer = `<form><div id="prompt-textarea" contenteditable="true"></div><button data-testid="send-button">s</button></form>`;
const user = `<div data-message-author-role="user">${marker}\n\nfixture</div>`;
const answer = text => `<div data-message-author-role="assistant"><div class="markdown">${text}</div></div>`;
const copy = `<button data-testid="copy-turn-action-button" aria-label="Kopieren">c</button>`;
const stopGlyph = `<button type="button"><svg class="icon-primary-action"><path d="M4.5 5.75C4.5 5.05964 5.05964 4.5 5.75 4.5H14.25C14.9404 4.5 15.5 5.05964 15.5 5.75V14.25C15.5 14.9404 14.9404 15.5 14.25 15.5H5.75C5.05964 15.5 4.5 14.9404 4.5 14.25V5.75Z"></path></svg></button>`;

function run(body, args, url = conversation) {
  const { window } = new JSDOM(`<!doctype html><body>${body}</body>`, { url });
  // jsdom has no layout. Every node is drawn unless its own style hides it.
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 0, top: 0 });
  const globals = { document: window.document, location: window.location, getComputedStyle: window.getComputedStyle, Node: window.Node };
  const saved = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
  Object.assign(globalThis, globals);
  try { return chatDom({ marker, expectedUrl: url, ...args }); }
  finally { Object.assign(globalThis, saved); window.close(); }
}
const observe = body => run(body, { action: "observe" });

test("completion is structural: a copy action after the answer, in any language, without Stop", () => {
  const done = observe(`<main>${user}${answer("answer")}${copy}</main>${composer}`);
  assert.equal(done.phase, "complete");
  assert.equal(done.result, "answer");
  assert.equal(observe(`<main>${user}${answer("part")}${copy}</main><form>${stopGlyph}</form>`).phase, "running");
  // A copy action that belongs to an earlier turn does not finish this one.
  assert.equal(observe(`<main>${copy}${user}${answer("part")}</main>${composer}`).phase, "unknown");
  assert.equal(observe(`<main>${user}${answer("part")}</main><button data-testid="stop-button">x</button>`).phase, "running");
});

test("only a visible copy action of this answer counts, and a turn error beats it", () => {
  const feedback = `<div data-turn-key="t"><div class="turn-action-controls"><button>Feedback</button></div></div>`;
  assert.equal(observe(`<main>${user}${answer("part")}${feedback}</main>${composer}`).phase, "unknown");
  const hidden = `<button data-testid="copy-turn-action-button" style="display:none">c</button>`;
  assert.equal(observe(`<main>${user}${answer("part")}${hidden}</main>${composer}`).phase, "unknown");
  const error = observe(`<main>${user}${answer("partial")}${copy}<button data-testid="regenerate-thread-error-button">r</button></main>${composer}`);
  assert.deepEqual([error.phase, error.reason, error.result], ["failed", "response_error", undefined]);
});

test("a limit notice keeps the observed marker and conversation URL", () => {
  const seen = observe(`<div role="dialog">Too many requests</div><main>${user}${answer("part")}</main>${composer}`);
  assert.deepEqual([seen.phase, seen.reason, seen.markerObserved, seen.assistantProgress, seen.chatUrl],
    ["limited", "rate_limited", true, true, conversation]);
  const login = observe(`<button>Log in</button><main>${user}</main>`);
  assert.deepEqual([login.phase, login.reason, login.markerObserved], ["blocked", "login", true]);
});

test("limits and blockers are told apart by reason", () => {
  const cases = [
    [`<div role="dialog">Too many requests. You're making requests too quickly.<button>Got it</button></div>`, "limited", "rate_limited"],
    [`<div role="dialog">요청이 너무 많습니다</div>`, "limited", "rate_limited"],
    [`<div role="alert">Your session has expired. Please log in again.</div>`, "blocked", "session_expired"],
    [`<iframe src="https://challenges.cloudflare.com/x"></iframe>`, "blocked", "cloudflare"],
    [`<div id="challenge-form"></div>`, "blocked", "cloudflare"],
    [`<button>Log in</button>`, "blocked", "login"],
  ];
  for (const [notice, phase, reason] of cases) {
    const result = observe(`${notice}<main>${user}${answer("part")}</main>${composer}`);
    assert.deepEqual([result.phase, result.reason], [phase, reason], notice);
    // Every action stops at the same check, and none clicks.
    assert.equal(run(`${notice}<main></main>${composer}`, { action: "send", draft: "x" }).clicked, false);
  }
  // The same words inside an answer are content, not a notice.
  assert.equal(observe(`<main>${user}${answer("Too many requests is HTTP 429")}${copy}</main>`).phase, "complete");
});

test("rejected and failed responses carry their own reason", () => {
  const tooLong = observe(`<div role="alert">The message you submitted was too long, please edit it and resubmit.</div><main>${user}</main>${composer}`);
  assert.deepEqual([tooLong.phase, tooLong.reason], ["failed", "message_too_long"]);
  const warning = observe(`<div role="alert">ChatGPT is temporarily unavailable</div><main>${user}${answer("")}</main>${composer}`);
  assert.deepEqual([warning.phase, warning.reason], ["failed", "warning"]);
  const retry = observe(`<main>${user}${answer("")}<button data-testid="regenerate-thread-error-button">r</button></main>${composer}`);
  assert.deepEqual([retry.phase, retry.reason], ["failed", "response_error"]);
  // A warning never hides a running or finished answer.
  assert.equal(observe(`<div role="alert">Try again later</div><main>${user}${answer("answer")}${copy}</main>`).phase, "complete");
});

test("a Work conversation or a selected Work composer is refused before input", () => {
  const radios = selected => ["Chat", "Work"].map(name =>
    `<button role="radio" aria-checked="${name === selected}">${name}</button>`).join("");
  assert.deepEqual(run(`${radios("Chat")}${composer}`, { action: "focus", bootstrap: true }, home), { ready: true });
  assert.equal(run(`${radios("Work")}${composer}`, { action: "focus", bootstrap: true }, home).reason, "work_mode");
  // No mode controls at all is not a refusal.
  assert.deepEqual(run(composer, { action: "focus", bootstrap: true }, home), { ready: true });
  const history = badge => `<nav><a href="/c/00000000-0000-4000-8000-000000000001"><span data-thread-title>t</span>${badge}</a></nav>`;
  const refused = run(`${history("<span>Work</span>")}${composer}`, { action: "send", draft: "x" });
  assert.deepEqual([refused.phase, refused.reason, refused.clicked], ["blocked", "work_mode", false]);
  assert.deepEqual(run(`${history("")}${composer}`, { action: "focus" }), { ready: true });
  // A thread title that says Work is not the badge.
  assert.deepEqual(run(`<nav><a href="/c/00000000-0000-4000-8000-000000000001"><span data-thread-title>Work</span></a></nav>${composer}`,
    { action: "focus" }), { ready: true });
});
