import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";

const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const marker = "[akra-chat:composition-fixture]";
const userTurn = '<div data-message-author-role="user">' + marker + "</div>";
const approval = '<section data-approval><div role="alert"><p>Allow ChatGPT to use Fixture App?</p></div>'
  + '<button>Always allow</button><button>Deny</button><button>Allow once</button></section>';
const handoff = '<section data-handoff><button data-action="stay" data-x="100">Stay in Chat 24</button>'
  + '<button data-action="work" data-x="300">Continue in Work <kbd>Return</kbd></button></section>';

function browser(html, url = conversation) {
  const dom = new JSDOM(html, { url, runScripts: "outside-only" });
  const { window } = dom, { document } = window;
  const elements = () => [...document.querySelectorAll("*")];
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, top: 0, left: this.hasAttribute("data-x") ? Number(this.getAttribute("data-x")) : 1000 + elements().indexOf(this) * 20 };
  };
  document.elementFromPoint = x => [...document.querySelectorAll("button")].find(button => {
    const rect = button.getBoundingClientRect();
    return x >= rect.left && x < rect.left + rect.width;
  }) ?? document.body;
  const evaluate = (fn, args) => window.eval("(" + fn.toString() + ")(" + JSON.stringify(args) + ")");
  return { dom, window, document, evaluate };
}

test("a normal approval gate still permits only the explicit approval action", t => {
  const b = browser("<main>" + userTurn + approval + "</main>");
  t.after(() => b.window.close());
  const seen = b.evaluate(chatDom, { action: "observe", marker, expectedUrl: conversation });
  assert.deepEqual([seen.phase, seen.reason, seen.approval.app], ["blocked", "approval", "Fixture App"]);
  const decision = b.evaluate(chatDom, { action: "approve", marker, expectedUrl: conversation, cardId: seen.approval.id, choice: "allow" });
  assert.equal(decision.state, "ready", "the generic approval gate must not return before the constrained approval handler");
});

test("a Work handoff outranks a simultaneous approval card and blocks every input action", t => {
  const b = browser("<main>" + userTurn + approval + handoff + "</main>");
  t.after(() => b.window.close());
  const seen = b.evaluate(chatDom, { action: "observe", marker, expectedUrl: conversation });
  assert.deepEqual([seen.phase, seen.reason], ["blocked", "chat_work_handoff"]);
  assert.equal(seen.approval, undefined);
  for (const action of ["approve", "focus", "send", "prepare", "confirm", "chat_mode", "stop"]) {
    const result = b.evaluate(chatDom, { action, marker, expectedUrl: conversation, cardId: "irrelevant", choice: "allow", draft: "fixture" });
    assert.deepEqual([result.phase, result.reason, result.ready, result.clicked], ["blocked", "chat_work_handoff", false, false], action);
  }
});

test("login and challenge gates cannot expose or resolve an unrelated approval prompt", t => {
  for (const [blocker, reason] of [['<button>Log in</button>', "login"], ['<div id="challenge-form"></div>', "cloudflare"]]) {
    const b = browser("<main>" + userTurn + approval + "</main>" + blocker);
    t.after(() => b.window.close());
    const seen = b.evaluate(chatDom, { action: "observe", marker, expectedUrl: conversation });
    assert.equal(seen.reason, reason);
    assert.equal(seen.approval, undefined);
    const result = b.evaluate(chatDom, { action: "approve", marker, expectedUrl: conversation, cardId: "irrelevant", choice: "allow" });
    assert.equal(result.reason, reason);
    assert.equal(result.clicked, false);
  }
});

