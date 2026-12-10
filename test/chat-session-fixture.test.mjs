import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";
import { chatDom } from "../chat-dom.mjs";

const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const otherConversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000002";
const temporaryConversation = conversation + "?temporary-chat=true";
const composerHtml = '<form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button">Send</button></form>';
const request = { requestId: "fixture-job", session: { mode: "new" }, instruction: "synthetic instruction", maxResumes: 1 };

async function fixture(t, { mode = "new", blocker, loseReply = false, navigateAfterInsert = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-session-"));
  let lease = await acquireHostLease(home), dom, clicks = 0, insertions = 0, lost = false;
  const loads = [];
  t.after(async () => { await lease?.release(); dom?.window.close(); await rm(home, { recursive: true, force: true }); });
  function install(url) {
    dom?.window.close();
    const history = mode === "continue" ? '<div data-message-author-role="user">older request</div><div data-message-author-role="assistant"><div class="markdown">older answer</div></div><button data-testid="copy-turn-action-button">Copy</button>' : "";
    dom = new JSDOM('<main>' + history + '</main>' + (blocker ?? "") + composerHtml, { url, runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 20, height: 20, left: 0, top: 0 });
    const { document } = dom.window;
    document.querySelector('[data-testid="send-button"]').addEventListener("click", () => {
      clicks++;
      const composer = document.querySelector("#prompt-textarea");
      const user = document.createElement("div");
      user.setAttribute("data-message-author-role", "user");
      user.textContent = composer.textContent;
      document.querySelector("main").append(user);
      composer.replaceChildren();
      const stop = document.createElement("button");
      stop.setAttribute("data-testid", "stop-button");
      stop.textContent = "Stop";
      document.querySelector("form").append(stop);
      dom.reconfigure({ url: mode === "temporary" ? temporaryConversation : conversation });
    });
  }
  const page = {
    url: () => dom?.window.location.href ?? "about:blank",
    load: async url => { loads.push(url); install(url); },
    focus() {},
    insertText(text) {
      insertions++;
      dom.window.document.querySelector("#prompt-textarea").append(text);
      if (navigateAfterInsert) dom.reconfigure({ url: otherConversation });
    },
    async evaluate(fn, args) {
      const result = dom.window.eval("(" + fn.toString() + ")(" + JSON.stringify(args) + ")");
      if (loseReply && !lost && args.action === "send" && result.clicked) { lost = true; throw new Error("SYNTHETIC_RESPONSE_LOST"); }
      return result;
    },
  };
  const create = () => new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, settleMs: 0 });
  const service = create();
  const session = mode === "continue" ? { mode, chatUrl: conversation } : { mode };
  return {
    service, session, loads, page,
    get clicks() { return clicks; }, get insertions() { return insertions; },
    navigate(url) { dom.reconfigure({ url }); },
    finish(text = "current answer") {
      const { document } = dom.window;
      document.querySelector('[data-testid="stop-button"]')?.remove();
      const response = document.createElement("div");
      response.setAttribute("data-message-author-role", "assistant");
      const markdown = document.createElement("div");
      markdown.className = "markdown"; markdown.textContent = text; response.append(markdown);
      const copy = document.createElement("button");
      copy.setAttribute("data-testid", "copy-turn-action-button");
      document.querySelector("main").append(response, copy);
    },
    finishRail({ matchingTitle = true, extraTurn = false, ownCopy = true } = {}) {
      const { document } = dom.window;
      document.querySelector('[data-testid="stop-button"]')?.remove();
      const main = document.querySelector("main");
      const requestText = main.textContent;
      main.innerHTML = `<header data-app-shell-titlebar="true"><div class="text-conversation-title"></div></header>
        <div data-rail-chat-transcript="true"><div data-virtualized-turn><div data-turn-key="current">
          <div data-chatgpt-assistant-response data-content-search-unit-key="current:assistant" data-final-response>
            <div data-markdown-text-style="assistant-message">current answer</div>
          </div>
          <div class="turn-action-controls">${ownCopy ? '<button aria-label="Copy">Copy</button>' : ''}</div>
        </div></div>${extraTurn ? '<div data-virtualized-turn><div data-turn-key="earlier"><p>another turn</p></div></div>' : ''}</div>`;
      main.querySelector(".text-conversation-title").textContent = matchingTitle ? "Tunnel " + requestText : "different request";
      if (!ownCopy) main.insertAdjacentHTML("beforeend", '<div class="turn-action-controls"><button aria-label="Copy">Copy</button></div>');
    },
    async restart() { await lease.release(); lease = await acquireHostLease(home); assert(lease); return create(); },
  };
}

for (const mode of ["new", "temporary", "continue"]) {
  test(mode + " conversation completes through serialized DOM functions and sends the same request only once", async t => {
    const f = await fixture(t, { mode });
    const job = { ...request, session: f.session };
    const first = await f.service.submit(job);
    assert.equal(first.delivery, "host_acknowledged");
    assert.equal(f.clicks, 1);
    assert.deepEqual(await f.service.submit(job), first);
    const running = await f.service.observe(job.requestId);
    assert.equal(running.phase, "running");
    assert.equal(running.delivery, "progress_observed");
    f.finish();
    assert.equal((await f.service.observe(job.requestId)).phase, "complete");
    assert.equal(await f.service.readResult(job.requestId), "current answer");
    const restarted = await f.restart();
    assert.equal(await restarted.readResult(job.requestId), "current answer");
    const saved = await restarted.submit(job);
    assert.equal(saved.phase, "complete");
    if (mode === "temporary") assert.equal(saved.chatUrl, undefined);
    assert.equal(f.clicks, 1);
    assert.deepEqual(f.loads, [mode === "new" ? "https://chatgpt.com/" : mode === "temporary" ? "https://chatgpt.com/?temporary-chat=true" : conversation]);
  });
}

for (const [mode, url] of [["new", temporaryConversation], ["temporary", temporaryConversation + "&other=true"]]) {
  test(mode + " conversation blocks observation on an unexpected query", async t => {
    const f = await fixture(t, { mode });
    assert.equal((await f.service.submit({ ...request, session: f.session })).delivery, "host_acknowledged");
    f.navigate(url);
    f.finish();
    assert.equal((await f.service.observe(request.requestId)).phase, "blocked");
    assert.equal(await f.service.readResult(request.requestId), null);
    assert.equal(f.clicks, 1);
  });
}

test("an acknowledged temporary rail turn reads its finished answer without a user bubble", async t => {
  const f = await fixture(t, { mode: "temporary" });
  const job = { ...request, session: f.session };
  assert.equal((await f.service.submit(job)).delivery, "host_acknowledged");
  f.finishRail();
  const observed = await f.service.observe(job.requestId);
  assert.equal(observed.phase, "complete");
  assert.equal(observed.delivery, "progress_observed");
  assert.equal(observed.chatUrl, undefined);
  assert.equal(await f.service.readResult(job.requestId), "current answer");
  assert.equal((await f.service.submit(job)).phase, "complete");
  assert.deepEqual(f.loads, ["https://chatgpt.com/?temporary-chat=true"]);
  assert.equal(f.clicks, 1);
});

for (const [name, options, rail] of [
  ["different request title", { mode: "temporary" }, { matchingTitle: false }],
  ["second rail turn", { mode: "temporary" }, { extraTurn: true }],
  ["copy button outside the turn", { mode: "temporary" }, { ownCopy: false }],
  ["normal conversation", { mode: "new" }, {}],
  ["uncertain send", { mode: "temporary", loseReply: true }, {}],
]) {
  test("the rail answer stays unknown when observing: " + name, async t => {
    const f = await fixture(t, options);
    const job = { ...request, session: f.session };
    await f.service.submit(job);
    f.finishRail(rail);
    assert.equal((await f.service.observe(job.requestId)).phase, "unknown");
    assert.equal(await f.service.readResult(job.requestId), null);
    assert.equal(f.clicks, 1);
  });
}

test("a lost DOM send reply is reconciled after host restart without resending", async t => {
  const f = await fixture(t, { loseReply: true });
  assert.equal((await f.service.submit(request)).delivery, "send_uncertain");
  const restarted = await f.restart();
  assert.equal((await restarted.submit(request)).delivery, "send_uncertain");
  f.finish("recovered answer");
  const observed = await restarted.observe(request.requestId);
  assert.equal(observed.phase, "complete");
  assert.equal(await restarted.readResult(request.requestId), "recovered answer");
  assert.equal(f.clicks, 1);
});

test("navigation after draft insertion cannot click a different conversation", async t => {
  const f = await fixture(t, { mode: "continue", navigateAfterInsert: true });
  const result = await f.service.submit({ ...request, session: f.session });
  assert.notEqual(result.delivery, "host_acknowledged");
  assert.equal(f.clicks, 0);
});

for (const [name, blocker, reason] of [
  ["login", '<button type="button">Log in</button>', "login"],
  ["challenge", '<div id="challenge-form"></div>', "cloudflare"],
]) {
  test(name + " screen blocks text insertion and send", async t => {
    const f = await fixture(t, { blocker });
    const result = await f.service.submit(request);
    assert.equal(result.phase, "blocked");
    assert.equal(result.reason, reason);
    assert.equal(result.delivery, "not_sent");
    assert.equal(f.insertions, 0);
    assert.equal(f.clicks, 0);
  });
}

test("serialized page observations cover every stable phase without retry clicks", () => {
  const marker = "[akra-chat:synthetic]";
  const user = '<div data-message-author-role="user">' + marker + '</div>';
  const answer = '<div data-message-author-role="assistant"><div class="markdown">answer</div></div>';
  const cases = [
    ["running", user + answer + '<button data-testid="stop-button">Stop</button>' + composerHtml],
    ["complete", user + answer + '<button data-testid="copy-turn-action-button">Copy</button>' + composerHtml],
    ["stopped", user + '<button>Thought stopped</button>' + composerHtml],
    ["failed", user + '<button data-testid="regenerate-thread-error-button">Retry</button>' + composerHtml],
    ["disconnected", '<div role="alert">Connection interrupted</div>' + composerHtml],
    ["load_failed", '<main><p>Unable to load this ChatGPT conversation</p></main>'],
    ["blocked", '<button>Log in</button>' + composerHtml],
    ["unknown", composerHtml],
  ];
  for (const [phase, body] of cases) {
    const dom = new JSDOM(body, { url: conversation, runScripts: "outside-only" });
    dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 20, height: 20 });
    let clicks = 0;
    dom.window.document.addEventListener("click", () => clicks++);
    try {
      const result = dom.window.eval("(" + chatDom.toString() + ")(" + JSON.stringify({ action: "observe", marker, expectedUrl: conversation }) + ")");
      assert.equal(result.phase, phase);
      assert.equal(clicks, 0);
    } finally { dom.window.close(); }
  }
});
