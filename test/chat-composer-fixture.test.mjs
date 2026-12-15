import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";

// The sanitized structure of the real home composer (akra-desktop#3238). No real text, id or account.
const fixture = await readFile(new URL("./fixtures/chat-composer-home.html", import.meta.url), "utf8");
const home = "https://chatgpt.com/";
const marker = "[akra-chat:00000000-0000-4000-8000-000000000002]";
const draft = marker + "\n\nfixture";

// The page keeps its DOM across actions. Edits follow the editor's observed shape: one <p> per line,
// an empty line as an empty paragraph with its trailing break.
function page(lines = []) {
  const { window } = new JSDOM(`<!doctype html><body>${fixture}</body>`, { url: home });
  const { document } = window;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 20, top: 30 });
  const editor = document.querySelector('div.ProseMirror[contenteditable="true"]');
  const send = document.querySelector('button[type="submit"]');
  const slot = send.parentElement;
  document.elementFromPoint = () => send.isConnected ? send : document.body;
  const paragraph = line => {
    const node = document.createElement("p");
    if (line) node.textContent = line;
    else node.innerHTML = '<br class="ProseMirror-trailingBreak">';
    if (!line && lines.length > 1) node.setAttribute("data-empty-paragraph", "true");
    return node;
  };
  const write = text => editor.replaceChildren(...(text ? text.split("\n") : [""]).map(paragraph));
  write(lines.join("\n"));
  const commands = [];
  document.execCommand = (command, _ui, value) => {
    commands.push(command);
    write(command === "insertText" ? value : "");
    return true;
  };
  const globals = { document, location: window.location, getComputedStyle: window.getComputedStyle, Node: window.Node };
  return {
    commands, editor,
    text: () => editor.textContent,
    // ChatGPT draws the send button only while the composer holds text.
    hideSend: () => send.remove(),
    drawSend: () => slot.append(send),
    run(action) {
      const saved = Object.fromEntries(Object.keys(globals).map(key => [key, globalThis[key]]));
      Object.assign(globalThis, globals);
      try { return chatDom({ action, marker, draft, expectedUrl: home, bootstrap: true }); }
      finally { Object.assign(globalThis, saved); }
    },
    close: () => window.close(),
  };
}

test("an inert inline suggestion is not a draft, but adjacent text and other widgets block", () => {
  const suggestion = '<span class="ProseMirror-widget" data-cumberbatch inert aria-hidden="true" contenteditable="false"><span>suggestion</span></span>';
  for (const [markup, empty] of [[suggestion, true], [suggestion + "typed", false],
    [suggestion.replace(" inert", ""), false], [suggestion.replace("data-cumberbatch", "data-other"), false]]) {
    const p = page();
    p.editor.innerHTML = '<p data-empty-paragraph data-placeholder="hint">' + markup
      + '<img class="ProseMirror-separator"><br class="ProseMirror-trailingBreak"></p>';
    const before = p.editor.innerHTML;
    assert.equal(p.run("focus").ready, empty);
    assert.equal(p.editor.innerHTML, before);
    const prepared = p.run("prepare");
    assert.equal(Boolean(prepared.point), empty);
    assert.deepEqual(p.commands, empty ? ["insertText"] : []);
    if (empty) assert.ok(p.run("confirm").point);
    else assert.equal(p.editor.innerHTML, before);
    p.close();
  }
});

test("real composer: a send button drawn after the draft gets the one point, never a second draft", () => {
  const p = page();
  p.hideSend();
  assert.deepEqual(p.run("focus"), { ready: true });
  const prepared = p.run("prepare");
  assert.equal(prepared.point, undefined);
  assert.equal(prepared.inserted, true);
  assert.deepEqual([prepared.diagnostic.check, prepared.diagnostic.region, prepared.diagnostic.draft.matched],
    ["send_count", "[data-composer-body]", true]);
  assert.ok(!JSON.stringify(prepared).includes("akra-chat") && !JSON.stringify(prepared).includes("fixture"));
  // The draft stays for the next confirm.
  assert.equal(p.text(), marker + "fixture");
  p.drawSend();
  assert.deepEqual(p.run("confirm"), { point: { x: 25, y: 35 } });
  assert.deepEqual(p.commands, ["insertText"]);
  p.close();
});

test("real composer: clear removes only this job's unchanged draft", () => {
  const p = page();
  p.hideSend();
  p.run("prepare");
  assert.deepEqual(p.run("clear"), { cleared: true });
  assert.equal(p.text(), "");
  const edited = page(["user words"]);
  assert.deepEqual(edited.run("clear"), { cleared: false });
  assert.equal(edited.text(), "user words");
  assert.deepEqual(edited.commands, []);
  p.close();
  edited.close();
});

test("real composer: focus never removes a draft, even one that starts with an Akra marker", () => {
  // A marker line cannot prove the rest is unchanged; the user may have edited it.
  for (const lines of [["T"], ["[akra-chat:11111111-2222-4333-8444-555555555555]", "", "T"], ["T", "[akra-chat:11111111-2222-4333-8444-555555555555]"]]) {
    const user = page(lines);
    const kept = user.run("focus");
    assert.deepEqual([kept.ready, kept.diagnostic.check], [false, "draft_present"], lines.join("|"));
    assert.deepEqual(user.commands, []);
    user.close();
  }
});
