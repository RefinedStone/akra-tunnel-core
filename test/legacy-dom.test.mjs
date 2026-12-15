import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { continuationDom } from "../legacy/index.mjs";

const url = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const user = '<article data-message-author-role="user" data-message-id="synthetic-turn">synthetic task</article>';
const composer = '<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" aria-label="Send prompt">Send</button></form>';
test("an empty editor with a follow-up suggestion accepts focus without removing user text", () => {
  const dom = new JSDOM(user + "<button>Thought failed</button>" + composer, { url, runScripts: "outside-only" });
  try {
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 100, height: 20 });
    const run = dom.window.eval("(" + continuationDom.toString() + ")");
    const box = dom.window.document.getElementById("prompt-textarea");
    box.innerHTML = '<p data-empty-paragraph><span class="ProseMirror-widget" data-cumberbatch inert aria-hidden="true" contenteditable="false">suggestion</span></p>';
    const args = { expectedUrl: url, expectedTurnId: "synthetic-turn" };
    assert.equal(run(args).composerEmpty, true);
    assert.equal(run({ ...args, action: "focus" }).focused, true);
    box.firstChild.append("typed");
    assert.equal(run(args).composerEmpty, false);
    assert.equal(run({ ...args, action: "focus" }).error, "DRAFT_PRESENT");
    assert.equal(box.textContent, "suggestiontyped");
  } finally {
    dom.window.close();
  }
});

const states = [
  ["failed", "<button>Thought failed</button>"],
  ["disconnected", '<div role="status">Connection interrupted. Waiting for the complete answer.</div>'],
  ["running", '<button data-testid="stop-button">Stop generating</button>'],
  ["complete", "<button>Read aloud</button>"],
  ["stopped", "<button>Response stopped</button>"],
  ["blocked", "<button>Allow</button>"],
  ["unknown", "<p>Unrecognized state</p>"],
];
test("legacy PagePort fixture reports every observation phase without Electron", () => {
  for (const [expected, tail] of states) {
    const dom = new JSDOM(user + tail + composer, { url, runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 20 });
    const result = dom.window.eval("(" + continuationDom.toString() + ")")({ expectedUrl: url });
    assert.equal(result.phase, expected);
    dom.window.close();
  }
  const dom = new JSDOM("<main><p>Unable to load this ChatGPT conversation.</p><button>Retry</button></main>", { url, runScripts: "outside-only" });
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 20 });
  assert.equal(dom.window.eval("(" + continuationDom.toString() + ")")({ expectedUrl: url }).phase, "load_failed");
  dom.window.close();
});

test("legacy PagePort keeps Akra's first-line ownership across later user messages", () => {
  const owned = '<article data-message-author-role="user">[akra-chat:00000000-0000-4000-8000-000000000001]\n\nSynthetic request</article>';
  const dom = new JSDOM(owned + user + "<button>Thought failed</button>" + composer, { url, runScripts: "outside-only" });
  try {
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 20 });
    const run = dom.window.eval("(" + continuationDom.toString() + ")");
    assert.equal(run({ expectedUrl: url }).reason, "akra_managed_chat");
    assert.deepEqual(JSON.parse(JSON.stringify(run({
      expectedUrl: url, expectedTurnId: "synthetic-turn", action: "focus",
    }))), { error: "AKRA_MANAGED_CHAT" });
    dom.window.document.querySelector("article").textContent =
      "[akra-chat:00000000-0000-4000-8000-000000000001] quoted inline";
    assert.equal(run({ expectedUrl: url }).reason, "failed");
  } finally {
    dom.window.close();
  }
});
