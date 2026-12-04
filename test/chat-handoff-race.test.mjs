import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { chatDom } from "../chat-dom.mjs";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const conversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000001";
const handoff = '<section data-handoff><button data-action="stay" data-x="100">Stay in Chat 24</button>'
  + '<button data-action="work" data-x="300">Continue in Work <kbd>Return</kbd></button></section>';

function browser() {
  const dom = new JSDOM('<main></main><form><div id="prompt-textarea" contenteditable="true"></div><button type="button" data-testid="send-button" data-action="send" data-x="10">Send</button></form>',
    { url: "https://chatgpt.com/", runScripts: "outside-only" });
  const { window } = dom, { document } = window;
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return { width: 10, height: 10, top: 0, left: Number(this.getAttribute("data-x") ?? 1000) };
  };
  document.elementFromPoint = x => [...document.querySelectorAll("button")].find(button => {
    const rect = button.getBoundingClientRect();
    return x >= rect.left && x < rect.left + rect.width;
  }) ?? document.body;
  // Also supports the trusted prepare path when this PR is composed with send hardening.
  document.execCommand = (command, _show, value) => {
    assert.equal(command, "insertText");
    const range = document.getSelection().getRangeAt(0);
    range.deleteContents(); range.insertNode(document.createTextNode(value));
    return true;
  };
  return { dom, window, document, evaluate: (fn, args) => window.eval("(" + fn.toString() + ")(" + JSON.stringify(args) + ")") };
}

async function fixture(t, swapAt) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-handoff-race-"));
  const lease = await acquireHostLease(home);
  const request = { requestId: "same-url-replaced-card", session: { mode: "new" }, instruction: "synthetic instruction", maxResumes: 0 };
  const file = path.join(home, "chat-jobs-v1", createHash("sha256").update(request.requestId).digest("hex") + ".json");
  const b = browser();
  t.after(async () => { await lease.release(); b.window.close(); await rm(home, { recursive: true, force: true }); });
  const { document } = b, composer = document.querySelector("#prompt-textarea");
  const state = { sends: 0, stays: 0, works: 0, swapped: false, events: [] };
  function replaceTarget() {
    if (state.swapped) return;
    state.swapped = true;
    const stay = document.querySelector('[data-action="stay"]'), work = document.querySelector('[data-action="work"]');
    // Keep the same DOM node at the old coordinate; only its action changes.
    stay.setAttribute("data-action", "work");
    stay.innerHTML = "Continue in Work <kbd>Return</kbd>";
    work.setAttribute("data-action", "stay");
    work.textContent = "Stay in Chat 23";
  }
  document.addEventListener("click", event => {
    const action = event.target.closest("button")?.getAttribute("data-action");
    if (action === "send") {
      state.sends++;
      const turn = document.createElement("div");
      turn.setAttribute("data-message-author-role", "user"); turn.textContent = composer.textContent;
      composer.replaceChildren(); document.querySelector("main").append(turn);
      document.querySelector("main").insertAdjacentHTML("beforeend", handoff);
      b.dom.reconfigure({ url: conversation });
    } else if (action === "stay") state.stays++;
    else if (action === "work") state.works++;
  });
  let pressed, tracking = false;
  const clock = { at: 0, now: () => clock.at, async sleep(ms) { clock.at += ms; } };
  const page = {
    url() {
      if (tracking && swapAt === "journal" && !state.swapped && existsSync(file) && JSON.parse(readFileSync(file, "utf8")).stayClicked) replaceTarget();
      return b.window.location.href;
    },
    load: async () => {}, focus() {}, insertText(text) { composer.append(text); },
    evaluate: async (fn, args) => b.evaluate(fn, args),
    cdp: {
      attach() {}, isAttached: () => true, on() {},
      async sendCommand(method, args) {
        assert.equal(method, "Input.dispatchMouseEvent");
        const target = document.elementFromPoint(args.x, args.y);
        if (tracking) state.events.push({ type: args.type, action: target.getAttribute("data-action") });
        if (args.type === "mousePressed") { pressed = target; if (tracking && swapAt === "pressed") replaceTarget(); }
        // Match browser click synthesis: press and release must hit the same node.
        if (args.type === "mouseReleased" && target === pressed) target.click();
      },
    },
  };
  const host = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, settleMs: 0, clock });
  assert.equal((await host.submit(request)).delivery, "host_acknowledged");
  assert.equal(state.sends, 1); tracking = true;
  return { host, state, request, b, page };
}

for (const moment of ["journal", "pressed"]) {
  test("same-URL target reuse after " + moment + " cannot click Work or replay a dispatched press", async t => {
    const f = await fixture(t, moment);
    await f.host.observe(f.request.requestId);
    assert.equal(f.state.swapped, true);
    assert.equal(f.state.works, 0, JSON.stringify(f.state.events));
    const before = f.state.events.length;
    await f.host.observe(f.request.requestId);
    if (moment === "journal") {
      assert.equal(before, 0, "reject a changed target before any mouse dispatch");
      assert.equal(f.state.stays, 1, "a rejected pre-press target leaves the click available");
      assert.equal(f.state.events.length, 2);
    } else {
      assert.equal(before, 1, "only the original press may reach the page");
      assert.equal(f.state.events.length, before, "never replay an attempted press");
    }
    const after = f.state.events.length;
    await f.host.observe(f.request.requestId); await f.host.submit(f.request);
    assert.equal(f.state.events.length, after);
    assert.equal(f.state.works, 0); assert.equal(f.state.sends, 1);
  });
}

test("the handoff target has a stable identity until its DOM node is replaced", async t => {
  const f = await fixture(t, "none");
  const marker = f.b.document.querySelector('[data-message-author-role="user"]').textContent.split("\n")[0];
  const observe = () => f.page.evaluate(chatDom, { action: "observe", marker, expectedUrl: conversation });
  const first = await observe();
  assert.equal(typeof first.handoffId, "string");
  assert.equal((await observe()).handoffId, first.handoffId);
  f.b.document.querySelector("[data-handoff]").outerHTML = handoff;
  const replaced = await observe();
  assert.deepEqual(replaced.stay, first.stay);
  assert.notEqual(replaced.handoffId, first.handoffId);
});
