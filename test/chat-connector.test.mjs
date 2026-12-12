import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";
import { chatDom } from "../chat-dom.mjs";

const fixture = await readFile(new URL("./fixtures/chat-connector.html", import.meta.url), "utf8");
const connector = { name: "Akra Tunnel", appId: "asdk_app_tunnel" };
const request = { requestId: "job", session: { mode: "new" }, instruction: "fixture", maxResumes: 0 };
const conversationUrl = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000003";

// Runs the shipped page functions in the fixture the way PagePort serializes them.
// `pick` is the menu's native response to a click: the app id of the chip it renders.
// `edit` changes the fixture first. `onInsert` runs after each native text insertion.
async function harness(t, { pick = button => button.dataset.appId, edit = () => {}, onInsert = () => {}, trusted = false, onMouseEvent = () => {}, mode = "new" } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-connector-"));
  const lease = await acquireHostLease(home);
  t.after(async () => { try { await lease.release(); } finally { await rm(home, { force: true, recursive: true }); } });
  const startUrl = mode === "temporary" ? "https://chatgpt.com/?temporary-chat=true" : mode === "continue" ? conversationUrl : "https://chatgpt.com/";
  const dom = new JSDOM(fixture, { url: startUrl, runScripts: "outside-only" });
  const { window } = dom;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 20, top: 30 });
  t.after(() => window.close());
  const { document } = window;
  edit(document);
  const composer = document.querySelector("#prompt-textarea");
  const state = { sends: 0, picks: 0, inserted: [], prepared: [], attaches: 0, mouse: [] };
  const send = document.querySelector('[data-testid="send-button"]');
  document.addEventListener("click", event => { if (event.target !== send) state.picks++; });
  send.addEventListener("click", () => state.sends++);
  for (const button of document.querySelectorAll('[role="listbox"] [role="button"]')) {
    button.addEventListener("click", () => {
      const chip = document.createElement("span");
      chip.setAttribute("app-mention-path", "app://" + pick(button));
      chip.setAttribute("app-mention-name", button.textContent);
      chip.append(document.createElement("img"), button.textContent);
      composer.replaceChildren(chip, " ");
    });
  }
  document.elementFromPoint = () => send;
  document.execCommand = (command, _ui, value) => {
    const selection = document.getSelection();
    const range = selection.getRangeAt(0);
    range.deleteContents();
    if (command === "insertText") {
      range.insertNode(document.createTextNode(value));
      state.prepared.push(value);
      onInsert(value, composer);
    }
    return true;
  };
  if (trusted) send.addEventListener("click", () => {
    const user = document.createElement("div");
    user.setAttribute("data-message-author-role", "user");
    for (const node of composer.childNodes) user.append(node.cloneNode(true));
    document.querySelector("main").append(user);
    composer.replaceChildren();
  });
  const page = {
    url: () => window.location.href,
    load: async url => assert.equal(url, startUrl),
    focus: () => {},
    insertText: text => { state.inserted.push(text); composer.append(text); onInsert(text, composer); },
    evaluate: async (fn, args) => window.eval(`(${fn})(${JSON.stringify(args)})`),
  };
  if (trusted) {
    let attached = false;
    page.cdp = {
      isAttached: () => attached,
      attach() { state.attaches++; attached = true; },
      async sendCommand(method, params) {
        assert.equal(attached, true);
        assert.equal(method, "Input.dispatchMouseEvent");
        state.mouse.push(params.type);
        onMouseEvent(params.type, composer);
        if (params.type === "mouseReleased") send.click();
      },
    };
  }
  const service = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, ...(mode === "temporary" ? { settleMs: 0 } : {}) });
  return { service, state, composer, page };
}

test("connector is picked through the shared mention menu, confirmed and sent once after its chip", async t => {
  const f = await harness(t);
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.delivery, "host_acknowledged");
  assert.equal(result.reason, undefined);
  assert.equal(f.state.sends, 1);
  assert.equal(f.state.picks, 1);
  assert.deepEqual(f.state.inserted.slice(0, 2), ["@", "Akra Tunnel"]);
  const chip = f.composer.firstChild;
  assert.equal(chip.getAttribute("app-mention-path"), "app://asdk_app_tunnel");
  assert.match(f.composer.textContent, /^Akra Tunnel \n\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
});

// Shape seen on 2026-12-07: no listbox or menu role, name and description joined without a space,
// and an empty ProseMirror separator image after the chip.
function roleLessMenu(document, appId = connector.appId) {
  document.querySelector('[role="listbox"]').remove();
  const row = document.createElement("button");
  row.type = "button";
  row.setAttribute("data-list-navigation-item", "true");
  row.setAttribute("data-plugin-impression-id", appId);
  row.innerHTML = '<div><span><span><span class="name">Akra Tunnel</span><span>akra-tunnel for windows</span></span></span></div>';
  row.addEventListener("click", () => {
    const composer = document.querySelector("#prompt-textarea");
    const chip = document.createElement("span");
    chip.setAttribute("app-mention-path", "app://" + appId);
    chip.setAttribute("app-mention-name", "Akra Tunnel");
    chip.append("Akra Tunnel");
    const separator = document.createElement("img");
    separator.className = "ProseMirror-separator";
    composer.replaceChildren(chip, separator);
  });
  document.body.append(row);
}

// Live 2026-12-12: a goal's second turn typed "@tunnel-win", then the legacy Akra-chat guard refused the pick.
// The refusal ended as chat_preflight_unconfirmed and left the query for the next turn to stop on.
test("a continued Akra chat still picks its connector and sends once", async t => {
  const f = await harness(t, { mode: "continue", edit: document => {
    const earlier = document.createElement("div");
    earlier.setAttribute("data-message-author-role", "user");
    earlier.textContent = "[akra-chat:00000000-0000-4000-8000-000000000001]\n\nearlier turn";
    document.querySelector("main").append(earlier);
  } });
  const result = await f.service.submit({ ...request, session: { mode: "continue", chatUrl: conversationUrl }, connector });
  assert.deepEqual([result.delivery, result.reason, f.state.picks, f.state.sends], ["host_acknowledged", undefined, 1, 1]);
  assert.match(f.composer.textContent, /^Akra Tunnel \n\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
});

test("a role-less mention row is picked by exact app ID and name, and the chip separator is not an attachment", async t => {
  const f = await harness(t, { edit: document => roleLessMenu(document) });
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.delivery, "host_acknowledged");
  assert.equal(result.reason, undefined);
  assert.equal(f.state.sends, 1);
});

test("a role-less mention row with another app ID is never clicked, and the typed query is removed", async t => {
  const f = await harness(t, { edit: document => roleLessMenu(document, "asdk_app_other") });
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.delivery, "not_sent");
  assert.equal(result.reason, "connector_not_found");
  assert.equal(f.state.picks, 0);
  assert.equal(f.state.sends, 0);
  assert.equal(f.composer.textContent, "");
});

test("an app name missing from the menu is not_sent and never clicks send", async t => {
  const f = await harness(t);
  const result = await f.service.submit({ ...request, connector: { name: "Missing App", appId: "asdk_app_missing" } });
  assert.equal(result.delivery, "not_sent");
  assert.equal(result.reason, "connector_not_found");
  assert.equal(f.state.picks, 0);
  assert.equal(f.state.sends, 0);
  assert.ok(!f.composer.textContent.includes("[akra-chat:"));
  // The typed "@Missing App" query is removed, so a later job does not stop on it as a user draft.
  assert.equal(f.composer.textContent, "");
});

test("a chip for another app fails confirmation, is not_sent and never clicks send", async t => {
  const f = await harness(t, { pick: () => "asdk_app_other" });
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.delivery, "not_sent");
  assert.equal(result.reason, "connector_unconfirmed");
  assert.equal(f.state.picks, 1);
  assert.equal(f.state.sends, 0);
  // A repeated submit returns the stored outcome and does not retry.
  assert.equal((await f.service.submit({ ...request, connector })).reason, "connector_unconfirmed");
  assert.equal(f.state.sends, 0);
});

test("without a connector the composer is sent as plain text and the menu is never used", async t => {
  const f = await harness(t);
  const result = await f.service.submit(request);
  assert.equal(result.delivery, "host_acknowledged", JSON.stringify({ result, state: f.state }));
  assert.equal(f.state.sends, 1);
  assert.equal(f.state.picks, 0);
  assert.equal(f.state.inserted.length, 1);
  assert.match(f.state.inserted[0], /^\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
});

test("without a connector a chip already in the composer still blocks the send", async t => {
  const f = await harness(t);
  f.composer.innerHTML = '<span app-mention-path="app://asdk_app_tunnel">Akra Tunnel</span>';
  const result = await f.service.submit(request);
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.state.sends, 0);
});

test("an invalid connector is rejected before any page work", async t => {
  const f = await harness(t);
  for (const bad of [{ name: "Akra Tunnel" }, { name: "", appId: "asdk_app_tunnel" }, { name: "x", appId: "other" }, "Akra Tunnel"]) {
    assert.throws(() => f.service.submit({ ...request, connector: bad }), /CHAT_REQUEST_INVALID/);
  }
  assert.equal(f.state.inserted.length, 0);
});

test("without an open mention menu a same-label button elsewhere is never clicked", async t => {
  const f = await harness(t, { edit: document => {
    document.querySelector('[role="listbox"]').remove();
    document.body.insertAdjacentHTML("beforeend", '<button type="button">Akra Tunnel</button>');
  } });
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.reason, "connector_not_found");
  assert.equal(f.state.picks, 0);
  assert.equal(f.state.sends, 0);
});

test("a disabled menu entry is never clicked", async t => {
  const f = await harness(t, { edit: document => {
    document.querySelector('[data-app-id="asdk_app_tunnel"]').setAttribute("aria-disabled", "true");
  } });
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.reason, "connector_not_found");
  assert.equal(f.state.picks, 0);
  assert.equal(f.state.sends, 0);
});

for (const [name, change] of [
  ["replaced by another app", chip => chip.setAttribute("app-mention-path", "app://asdk_app_other")],
  ["renamed with the same app id", chip => chip.setAttribute("app-mention-name", "Other App")],
  ["removed", chip => chip.remove()],
]) {
  test(`a chip ${name} after confirmation is not_sent and never clicks send`, async t => {
    const f = await harness(t, { onInsert: (text, composer) => {
      if (text.includes("[akra-chat:")) change(composer.querySelector("[app-mention-path]"));
    } });
    const result = await f.service.submit({ ...request, connector });
    assert.equal(result.delivery, "not_sent");
    assert.equal(result.reason, "connector_unconfirmed");
    assert.equal(f.state.sends, 0);
  });
}

test("a connector object changed while the request waits is not used", async t => {
  const f = await harness(t);
  const mutable = { ...connector };
  const pending = f.service.submit({ ...request, connector: mutable });
  Object.assign(mutable, { name: "Other App", appId: "asdk_app_other" });
  assert.equal((await pending).delivery, "host_acknowledged");
  assert.equal(f.composer.firstChild.getAttribute("app-mention-path"), "app://asdk_app_tunnel");
  await assert.rejects(f.service.submit({ ...request, connector: mutable }), /CHAT_REQUEST_CONFLICT/);
});

test("the marker after a chip is observed in the sent user message", async t => {
  const f = await harness(t);
  await f.service.submit({ ...request, connector });
  const draft = f.composer.textContent;
  const marker = draft.match(/\[akra-chat:[a-f0-9-]+\]/)[0];
  const message = f.composer.ownerDocument.createElement("div");
  message.setAttribute("data-message-author-role", "user");
  message.append(f.composer.firstChild.cloneNode(true), draft.slice(draft.indexOf("\n")));
  f.composer.replaceChildren();
  f.composer.ownerDocument.querySelector("main").prepend(message);
  const observed = await f.page.evaluate(chatDom, { action: "observe", marker, expectedUrl: "https://chatgpt.com/" });
  assert.equal(observed.markerObserved, true);
});

test("a failed selection leaves the composer as is and the next job on the same page fails closed", async t => {
  const f = await harness(t, { pick: () => "asdk_app_other" });
  assert.equal((await f.service.submit({ ...request, connector })).reason, "connector_unconfirmed");
  const residue = f.composer.innerHTML;
  const next = await f.service.submit({ ...request, requestId: "next" });
  assert.equal(next.delivery, "not_sent");
  assert.equal(f.composer.innerHTML, residue);
  assert.equal(f.state.sends, 0);
});

const showHandoff = document => {
  const notice = document.createElement("section");
  notice.innerHTML = '<button>Stay in Chat 24</button><button>Continue in Work <kbd>Return</kbd></button>';
  document.querySelector("main").append(notice);
};

for (const moment of ["trigger", "query", "pick", "focus_append"]) {
  test(`a handoff appears during connector ${moment} and blocks all later input and repeat submit`, async t => {
    const f = await harness(t, {
      onInsert: (text, composer) => {
        if ((moment === "trigger" && text === "@") || (moment === "query" && text === connector.name)) showHandoff(composer.ownerDocument);
      },
      pick: button => {
        if (moment === "pick") showHandoff(button.ownerDocument);
        return button.dataset.appId;
      },
    });
    if (moment === "focus_append") {
      const evaluate = f.page.evaluate;
      f.page.evaluate = async (fn, args) => {
        const answer = await evaluate(fn, args);
        if (args.action === "focus_append") showHandoff(f.composer.ownerDocument);
        return answer;
      };
    }
    const job = { ...request, connector };
    const result = await f.service.submit(job);
    assert.deepEqual([result.delivery, result.phase, result.reason], ["not_sent", "blocked", "chat_work_handoff"]);
    assert.deepEqual(f.state.inserted, moment === "trigger" ? ["@"] : ["@", connector.name]);
    assert.equal(f.state.picks, ["pick", "focus_append"].includes(moment) ? 1 : 0);
    assert.equal(f.state.sends, 0);
    const before = structuredClone(f.state);
    assert.deepEqual(await f.service.submit(job), result);
    assert.deepEqual(f.state, before, "the reserved request never replays an interrupted selection");
  });
}

test("trusted input preserves the selected connector and Markdown through one attached CDP click", async t => {
  const f = await harness(t, { trusted: true });
  const instruction = "# Heading\n- item\n\n```js\nconst x = '😀';\n```";
  const result = await f.service.submit({ ...request, instruction, connector });
  assert.equal(result.delivery, "host_acknowledged");
  assert.equal(f.state.sends, 1);
  assert.equal(f.state.picks, 1);
  assert.equal(f.state.attaches, 1);
  assert.deepEqual(f.state.inserted, ["@", "Akra Tunnel"]);
  assert.equal(f.state.prepared.length, 1);
  assert.ok(f.state.prepared[0].endsWith(instruction));
  assert.deepEqual(f.state.mouse, ["mouseMoved", "mousePressed", "mouseReleased"]);
  const user = f.composer.ownerDocument.querySelector('[data-message-author-role="user"]');
  assert.equal(user.querySelector("[app-mention-path]").getAttribute("app-mention-path"), "app://asdk_app_tunnel");
  assert.ok(user.textContent.endsWith(instruction));
  await f.service.submit({ ...request, instruction, connector });
  assert.equal(f.state.sends, 1);
});

for (const change of [
  chip => chip.setAttribute("app-mention-path", "app://asdk_app_other"),
  chip => chip.setAttribute("app-mention-name", "Other App"),
  chip => chip.remove(),
]) {
  test("a connector changed by trusted insertion fails closed without a mouse event", async t => {
    const f = await harness(t, { trusted: true, onInsert(text, composer) {
      if (text.includes("[akra-chat:")) change(composer.querySelector("[app-mention-path]"));
    } });
    const result = await f.service.submit({ ...request, connector });
    assert.equal(result.delivery, "not_sent");
    assert.equal(result.reason, "connector_unconfirmed");
    assert.deepEqual(f.state.mouse, []);
    assert.equal(f.state.sends, 0);
  });
}

test("trusted click recheck preserves a composer edit after the initial confirmation without pressing send", async t => {
  const f = await harness(t, { trusted: true, onMouseEvent(type, composer) {
    if (type === "mouseMoved") composer.append(" user edit");
  } });
  const result = await f.service.submit({ ...request, connector });
  assert.deepEqual(f.state.mouse, ["mouseMoved"]);
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.state.sends, 0);
  assert.ok(f.composer.textContent.endsWith(" user edit"));
  await f.service.submit({ ...request, connector });
  assert.deepEqual(f.state.mouse, ["mouseMoved"]);
  assert.equal(f.state.sends, 0);
});

test("temporary chat with a native connector chip completes through one trusted send and marker-bound result", async t => {
  const f = await harness(t, { mode: "temporary", trusted: true });
  const job = { ...request, session: { mode: "temporary" }, connector };
  assert.equal((await f.service.submit(job)).delivery, "host_acknowledged");
  const doc = f.composer.ownerDocument;
  const user = doc.querySelector('[data-message-author-role="user"]');
  assert.equal(user.querySelector("[app-mention-path]").getAttribute("app-mention-path"), "app://asdk_app_tunnel");
  const marker = user.textContent.match(/\[akra-chat:[a-f0-9-]+\]/)[0];
  assert.equal((await f.service.observe(job.requestId)).delivery, "message_observed");
  doc.querySelector("main").insertAdjacentHTML("beforeend", '<div data-message-author-role="assistant"><div class="markdown">fixture temporary answer</div></div><button data-testid="copy-turn-action-button">Copy</button>');
  assert.equal((await f.service.observe(job.requestId)).phase, "complete");
  assert.deepEqual(await f.service.readResultEvidence(job.requestId), { text: "fixture temporary answer", marker });
  assert.equal((await f.service.submit(job)).phase, "complete");
  assert.equal(f.state.picks, 1);
  assert.equal(f.state.sends, 1);
  assert.equal(await f.page.url(), "https://chatgpt.com/?temporary-chat=true");
});

for (const edited of [false, true]) {
  test("interrupted connector input " + (edited ? "preserves edited text" : "clears its own trigger"), async t => {
    const f = await harness(t);
    const insert = f.page.insertText;
    f.page.insertText = text => {
      if (text === "@") return insert(text);
      if (edited) f.composer.append("my note");
      throw new Error("input interrupted");
    };
    const result = await f.service.submit({ ...request, connector });
    assert.equal(result.delivery, "not_sent");
    assert.equal(f.composer.textContent, edited ? "@my note" : "");
    assert.equal(f.state.sends, 0);
  });
}

test("a confirmed chip is removed when preflight fails before draft insertion", async t => {
  const f = await harness(t, { trusted: true });
  f.page.cdp.attach = () => { throw new Error("unavailable"); };
  const result = await f.service.submit({ ...request, connector });
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.composer.textContent, "");
  assert.equal(f.state.sends, 0);
});
