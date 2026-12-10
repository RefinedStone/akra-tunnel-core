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

function run(body, args, url = conversation, top) {
  const { window } = new JSDOM(`<!doctype html><body>${body}</body>`, { url });
  // jsdom has no layout. Every node is drawn unless its own style hides it.
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 0, top: 0 });
  if (top) window.document.elementFromPoint = () => window.document.querySelector(top);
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

const powerAnswer = body => `<div data-content-search-unit-key="answer"><h4 data-conversation-role="assistant" class="sr-only">Heading</h4>${body}</div>`;
const powerText = text => `<div data-markdown-text-style="assistant-message">${text}</div>`;
const powerToolbar = name => `<div class="turn-action-controls"><button aria-label="${name}">action</button></div>`;
const powerTurn = body => `<div data-turn-key="turn"><div data-user-message-bubble>${marker}</div>${body}</div>`;

test("the assistant search unit and its localized toolbar identify a completed Power answer", () => {
  const nestedTool = `<div data-content-search-unit-key="tool">${powerText("nested tool output")}</div>`;
  const response = powerAnswer(powerText("final reply") + nestedTool);
  for (const label of ["Copy", "复制", "복사"]) {
    const done = observe(powerTurn(powerToolbar(label) + response + powerToolbar(label)) + composer);
    assert.deepEqual([done.phase, done.markerCount, done.result], ["complete", 1, "final reply"]);
  }
  assert.equal(observe(powerTurn(response + powerToolbar("Copy")) + stopGlyph + composer).phase, "running");
});

test("a Power turn needs its own answer body and a visible completion control after it", () => {
  const response = powerAnswer(powerText("part"));
  const cases = [
    powerTurn(powerToolbar("Copy") + response),
    powerTurn(response) + `<div data-turn-key="other">${powerToolbar("Copy")}</div>`,
    powerTurn(powerAnswer(powerText("part") + `<div data-content-search-unit-key="tool">${powerToolbar("Copy")}</div>`)),
    powerTurn(powerAnswer(powerText(`part${powerToolbar("Copy")}`))),
    powerTurn(response + powerToolbar("Copy code")),
    powerTurn(response + `<div hidden>${powerToolbar("Copy")}</div>`),
    powerTurn(powerAnswer(`<div data-content-search-unit-key="tool">${powerText("tool output")}</div>`) + powerToolbar("Copy")),
    powerTurn(`<div data-content-search-unit-key="other">${powerText("unowned content")}</div>` + powerToolbar("Copy")),
  ];
  for (const html of cases) {
    const seen = observe(html + composer);
    assert.deepEqual([seen.phase, seen.result], ["unknown", undefined], html);
  }
});

test("the answer leaves out screen-reader-only headings, by class or by clipped 1px style, and keeps visible content", () => {
  const content = `<p>visible line</p><pre><code>const x = 1;</code></pre><ul><li>item one</li><li>item two</li></ul>`;
  const clipped = `style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)"`;
  const turns = {
    en: `<article data-chatgpt-search-unit-key="u:assistant"><h6 class="sr-only">ChatGPT said:</h6><div data-message-author-role="assistant"><div class="markdown">${content}</div></div></article>`,
    ko: `<article data-chatgpt-search-unit-key="u:assistant"><h6 ${clipped}>ChatGPT 답변:</h6><div data-message-author-role="assistant">${content}</div></article>`,
    inner: `<div data-message-author-role="assistant"><div class="markdown"><span class="sr-only">heading</span>${content}</div></div>`,
  };
  for (const [name, turn] of Object.entries(turns)) {
    const done = observe(`<main>${user}${turn}${copy}</main>${composer}`);
    assert.equal(done.phase, "complete", name);
    assert.doesNotMatch(done.result, /ChatGPT|heading/, name);
    assert.match(done.result, /^visible line\s*const x = 1;\s*item one\s*item two$/, name);
  }
  // Inside a line the hidden node leaves no break; an undrawn node leaves no text; blocks stay on their own lines.
  const inline = `<div class="markdown"><p>Hello <span class="sr-only">note</span><code>world</code>.</p><p style="display:none">gone</p><p>next</p></div>`;
  const done = observe(`<main>${user}<div data-message-author-role="assistant">${inline}</div>${copy}</main>${composer}`);
  assert.equal(done.result, "Hello world.\nnext");
});

test("hidden inline and block elements do not introduce boundaries, while visible breaks survive", () => {
  const cases = [
    ['<p>A<span style="display:none">note</span>B</p>', "AB"],
    ['<p>A <span style="display:none">note</span>B</p>', "A B"],
    ['<p>A<span class="sr-only" style="display:block">note</span>B</p>', "AB"],
    ['<p>A<span style="display:none">note</span><br>B</p>', "A\nB"],
    ['<p>A<span style="display:none">note</span><br><br>B</p>', "A\n\nB"],
    ['<pre><code>A<span style="display:none">note</span>B</code></pre>', "AB"],
  ];
  for (const [html, expected] of cases) {
    const done = observe(`<main>${user}${answer(html)}${copy}</main>${composer}`);
    assert.equal(done.result, expected, html);
  }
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

// The handoff card as the 2026-12-04 screen showed it. Synthetic, not a captured DOM.
const card = ({ stay = "Chat에 머무르기 <span>24</span>", work = "Work에서 계속하기 <kbd>⏎</kbd>", hidden = "" } = {}) =>
  `<div data-testid="handoff"><h3>ChatGPT Work에서 계속하세요</h3><p>문서 작성 및 편집, 앱 사용, 여러 단계의 작업 완료</p>`
  + `<button id="stay"${hidden}>${stay}</button><button id="work"${hidden}>${work}</button></div>`;

test("a visible handoff card blocks with its reason and gives the Stay position only when Stay is on top", () => {
  const seen = run(`<main>${user}${answer("")}${card()}</main>${composer}`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([seen.phase, seen.reason, seen.markerObserved, seen.stay], ["blocked", "chat_work_handoff", true, { x: 5, y: 5 }]);
  const english = run(`<main>${user}${card({ stay: "Stay in Chat 30", work: "Continue in Work Return" })}</main>`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([english.reason, english.stay], ["chat_work_handoff", { x: 5, y: 5 }]);
  // Something else on top, such as Continue in Work, gives no position, so nothing can be clicked.
  for (const top of [undefined, "#work"]) {
    const covered = run(`<main>${user}${card()}</main>`, { action: "observe" }, conversation, top);
    assert.deepEqual([covered.reason, covered.stay], ["chat_work_handoff", undefined]);
  }
});

test("the handoff card after a later user turn is reported but gives no Stay position to an older request", () => {
  const later = `<div data-message-author-role="user">later</div>`;
  const older = run(`<main>${user}${answer("")}${later}${card()}</main>${composer}`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([older.phase, older.reason, older.markerObserved, older.stay, older.handoffId], ["blocked", "chat_work_handoff", true, undefined, undefined]);
  const own = run(`<main>${later}${answer("x")}${user}${card()}</main>${composer}`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([own.reason, own.stay], ["chat_work_handoff", { x: 5, y: 5 }]);
  assert.equal(typeof own.handoffId, "string");
  // Without the request marker no turn is bound, so nothing can be clicked.
  const unbound = run(`<main>${later}${card()}</main>${composer}`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([unbound.reason, unbound.stay], ["chat_work_handoff", undefined]);
});

test("a collapsed handoff card in Previous activity is still reported, with no position", () => {
  const collapsed = `<details><summary>Previous activity</summary>${card({ hidden: ' style="display:none"' })}</details>`;
  const seen = run(`<main>${user}${collapsed}</main>${composer}`, { action: "observe" }, conversation, "#stay");
  assert.deepEqual([seen.phase, seen.reason, seen.stay], ["blocked", "chat_work_handoff", undefined]);
});

test("no input action runs while the card is visible, and chat_mode passes only without it", () => {
  for (const action of ["focus", "send", "chat_mode", "stop"]) {
    const refused = run(`${card()}${composer}`, { action, draft: "x", bootstrap: true }, home, "#stay");
    assert.deepEqual([refused.ready, refused.clicked, refused.reason], [false, false, "chat_work_handoff"], action);
  }
  assert.deepEqual(run(`<main>${user}${answer("answer")}</main>${composer}`, { action: "chat_mode" }), { ready: true });
  const work = `<button role="radio" aria-checked="true">Work</button>`;
  assert.equal(run(`${work}${composer}`, { action: "chat_mode" }, home).reason, "work_mode");
});

test("a gone card, an earlier card and similar answer text are not a handoff", () => {
  assert.equal(observe(`<main>${user}${answer("answer")}${copy}</main>${composer}`).phase, "complete");
  // A card above the last user turn belongs to an earlier request.
  const earlier = observe(`<main>${card()}${user}${answer("answer")}${copy}</main>`);
  assert.deepEqual([earlier.phase, earlier.reason], ["complete", undefined]);
  // Labels inside the answer, even as buttons, are content.
  const quoted = answer(`Click <button>Stay in Chat 24</button> or <button>Continue in Work ⏎</button>. ChatGPT Work에서 계속하세요`);
  const content = observe(`<main>${user}${quoted}${copy}</main>`);
  assert.deepEqual([content.phase, content.reason], ["complete", undefined]);
  // The labels without a countdown or key hint, or with a third button, are not the card.
  assert.equal(observe(`<main>${user}${answer("part")}<div><button>Stay in Chat</button><button>Continue in Work</button></div></main>`).reason, undefined);
  assert.equal(observe(`<main>${user}${answer("part")}${card().replace("</div>", "<button>Later</button></div>")}</main>`).reason, undefined);
});

test("a card-less stall is reported only when a Work proposal has neither progress nor completion", () => {
  const proposal = answer("This needs ChatGPT Work. Continue in ChatGPT Work to finish it.");
  const stalled = observe(`<main>${user}${proposal}</main>${composer}`);
  assert.deepEqual([stalled.phase, stalled.reason], ["blocked", "chat_work_handoff_stalled"]);
  assert.equal(observe(`<main>${user}${answer("Work에서 계속하면 문서를 만들 수 있습니다")}</main>`).reason, "chat_work_handoff_stalled");
  assert.equal(observe(`<main>${user}${proposal}</main><button data-testid="stop-button">x</button>`).phase, "running");
  assert.equal(observe(`<main>${user}${proposal}${copy}</main>`).phase, "complete");
  assert.equal(observe(`<main>${user}${answer("part")}</main>`).reason, undefined);
});

// Plain-text editing as a contenteditable composer does it: one paragraph per line, and an empty
// line keeps its placeholder <br>. `shortcuts` mimics the Markdown rewrite typed input receives.
function prepare(draft, { body = composer, shortcuts = false, covered = false, chip, clear = false } = {}) {
  const { window } = new JSDOM(`<!doctype html><body>${body}</body>`, { url: home });
  const { document } = window;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 20, top: 30 });
  let clicks = 0;
  window.HTMLElement.prototype.click = () => { clicks++; };
  document.elementFromPoint = () => covered ? document.body : document.querySelector('[data-testid="send-button"]');
  const commands = [];
  document.execCommand = (command, _ui, value) => {
    commands.push(command);
    const target = document.activeElement?.value !== undefined ? document.activeElement : document.getSelection().anchorNode;
    if (target.value !== undefined) { target.value = command === "insertText" ? value : ""; return true; }
    const lines = command === "insertText" ? value.split("\n") : [""];
    const range = document.getSelection().getRangeAt(0);
    const chipped = chip && document.querySelector("[app-mention-path]");
    if (chipped) range.deleteContents();
    const nodes = (chipped ? lines.slice(1) : lines).map(line => {
      const heading = shortcuts && line.startsWith("# ");
      const node = document.createElement(heading ? "h1" : "p");
      node.innerHTML = line ? (shortcuts ? line.replace(/^# /, "").replace(/`([^`]*)`/g, "<code>$1</code>") : "") : "<br>";
      if (line && !shortcuts) node.textContent = line;
      return node;
    });
    if (chipped) {
      range.insertNode(document.createTextNode(lines[0]));
      document.querySelector("#prompt-textarea").append(...nodes);
    } else target.replaceChildren(...nodes);
    return true;
  };
  const globals = { document, location: window.location, getComputedStyle: window.getComputedStyle, Node: window.Node };
  const saved = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
  Object.assign(globalThis, globals);
  try {
    const result = chatDom({ action: "prepare", marker, draft, expectedUrl: home, bootstrap: true, chip });
    const editor = document.querySelector("#prompt-textarea");
    const kept = editor.value ?? editor.textContent;
    const cleared = clear ? chatDom({ action: "clear", marker, draft, expectedUrl: home, bootstrap: true, chip }) : undefined;
    return { result, clicks, commands, kept, cleared, left: editor.value ?? editor.textContent, chips: editor.querySelectorAll("[app-mention-path]").length };
  } finally { Object.assign(globalThis, saved); window.close(); }
}

test("prepare inserts Markdown, lines, emoji and long text unchanged and returns the one send point", () => {
  const drafts = [
    `${marker}\n\n# Title\n- item\n* star\n\n\`\`\`js\nconst a = \`x\`;\n\`\`\``,
    `${marker}\n\nfirst\n\n\nthird line with  two spaces `,
    `${marker}\n\n한국어 😀 👩‍👩‍👧 ✅`,
    `${marker}\n\n${"long line ".repeat(20_000)}\nend`,
  ];
  for (const draft of drafts) {
    const prepared = prepare(draft);
    assert.deepEqual(prepared.result, { point: { x: 25, y: 35 } }, draft.slice(0, 40));
    assert.deepEqual([prepared.clicks, prepared.commands], [0, ["insertText"]]);
  }
  const textarea = prepare(`${marker}\n\n# x\n`, { body: `<form><textarea id="prompt-textarea"></textarea><button data-testid="send-button">s</button></form>` });
  assert.deepEqual([textarea.result, textarea.left], [{ point: { x: 25, y: 35 } }, `${marker}\n\n# x\n`]);
});

test("confirm preserves the blank line after a native contenteditable text node", () => {
  const temporary = home + "?temporary-chat=true";
  const draft = marker + "\n\nfixture";
  const confirm = html => run(composer.replace("></div>", ">" + html + "</div>"),
    { action: "confirm", draft, bootstrap: true }, temporary, '[data-testid="send-button"]');
  assert.deepEqual(confirm(marker + "<div><br></div><div>fixture</div>"), { point: { x: 5, y: 5 } });
  for (const edited of [
    marker + "<div>fixture</div>",
    marker + "<div><br></div><div>edited fixture</div>",
  ]) {
    const refused = confirm(edited);
    assert.equal(refused.clicked, false);
    assert.equal(refused.diagnostic.check, "draft_mismatch");
  }
});

test("a rewritten draft is cleared and never sent", () => {
  for (const draft of [`${marker}\n\n# Title`, `${marker}\n\nuse \`code\``]) {
    const prepared = prepare(draft, { shortcuts: true });
    const { diagnostic, ...result } = prepared.result;
    assert.deepEqual(result, { ready: false, clicked: false, phase: "unknown" });
    assert.deepEqual([diagnostic.check, diagnostic.draft.matched, diagnostic.draft.expectedLength], ["draft_mismatch", false, draft.length]);
    // Structure only: the diagnostic never carries the draft or the marker.
    assert.ok(!JSON.stringify(diagnostic).includes("akra-chat") && !JSON.stringify(diagnostic).includes("Title"));
    assert.deepEqual([prepared.clicks, prepared.commands, prepared.left], [0, ["insertText", "delete"], ""]);
  }
});

test("prepare gives no point unless exactly one visible, enabled send button exists", () => {
  const form = buttons => `<form><div id="prompt-textarea" contenteditable="true"></div>${buttons}</form>`;
  const cases = [
    "",
    `<button data-testid="send-button">s</button><button aria-label="Send prompt">s</button>`,
    `<button data-testid="send-button" disabled>s</button>`,
    `<button data-testid="send-button" aria-disabled="true">s</button>`,
    `<button data-testid="send-button" style="display:none">s</button>`,
  ];
  for (const buttons of cases) {
    // The unchanged draft waits for a later confirm; the caller's clear removes it.
    const prepared = prepare(`${marker}\n\nfixture`, { body: form(buttons), clear: true });
    assert.equal(prepared.result.point, undefined, buttons);
    assert.deepEqual([prepared.result.inserted, prepared.result.diagnostic.check], [true, "send_count"], buttons);
    assert.deepEqual([prepared.clicks, prepared.kept, prepared.cleared, prepared.left], [0, `${marker}fixture`, { cleared: true }, ""], buttons);
  }
});

test("prepare preserves a user draft inserted after readiness and rejects a covered send point", () => {
  const edited = prepare(marker + "\n\nfixture", {
    body: '<form><div id="prompt-textarea" contenteditable="true">user draft</div><button data-testid="send-button">s</button></form>',
  });
  assert.equal(edited.result.point, undefined);
  assert.equal(edited.left, "user draft");
  assert.deepEqual(edited.commands, []);
  const covered = prepare(marker + "\n\nfixture", { covered: true, clear: true });
  assert.equal(covered.result.point, undefined);
  assert.equal(covered.result.diagnostic.check, "send_covered");
  assert.equal(covered.clicks, 0);
  assert.equal(covered.left, "");
});

test("prepare keeps the confirmed connector chip and puts the draft on its own line after it", () => {
  const chip = { name: "Akra Tunnel", appId: "asdk_app_tunnel" };
  const body = '<form><div id="prompt-textarea" contenteditable="true"><p><span app-mention-path="app://asdk_app_tunnel" app-mention-name="Akra Tunnel">Akra Tunnel</span> </p></div><button data-testid="send-button">s</button></form>';
  const draft = marker + "\n\n# fixture";
  const kept = prepare(draft, { body, chip });
  assert.deepEqual([kept.result, kept.chips, kept.commands, kept.clicks], [{ point: { x: 25, y: 35 } }, 1, ["insertText"], 0]);
  assert.equal(kept.left, "Akra Tunnel" + marker + "# fixture");
  // A send button that never comes: clear removes this job's text and keeps the verified chip.
  const late = prepare(draft, { body: body.replace('<button data-testid="send-button">s</button>', ""), chip, clear: true });
  assert.deepEqual([late.result.inserted, late.cleared, late.chips, late.clicks], [true, { cleared: true }, 1, 0]);
  assert.equal(late.left, "Akra Tunnel");
  const other = prepare(draft, { body, chip: { ...chip, appId: "asdk_app_other" } });
  assert.deepEqual([other.result.reason, other.commands, other.clicks], ["connector_unconfirmed", [], 0]);
  assert.equal(prepare(draft, { body }).result.point, undefined);
});

test("G2 counts visible matching user markers without counting nested selectors twice", () => {
  const result = observe(`<main>${user}${user}${answer("answer")}${copy}</main>${composer}`);
  assert.deepEqual([result.markerCount, result.phase, result.reason, result.result], [2, "failed", "duplicate_marker", undefined]);
  for (const action of ["stop", "approve", "send"]) {
    const ambiguous = run(`<main>${user}${user}${answer("answer")}${copy}</main>${composer}`, { action });
    assert.deepEqual([ambiguous.clicked, ambiguous.reason, ambiguous.markerCount], [false, "duplicate_marker", 2]);
  }
  assert.equal(observe(`<main>${user}${answer("answer")}${copy}</main>${composer}`).markerCount, 1);
});
