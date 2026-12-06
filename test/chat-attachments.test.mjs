import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { attachmentNamePattern, readAttachments } from "../chat-attachments.mjs";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const request = { requestId: "job", session: { mode: "new" }, instruction: "Describe the image.", maxResumes: 0 };
const PAGE = `<!doctype html><html><body><main>
  <form data-testid="composer">
    <div data-composer-attachments></div>
    <input type="file" data-testid="upload-photos-input" accept="image/*" multiple>
    <div id="prompt-textarea" contenteditable="true"></div>
    <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
  </form></main></body></html>`;

// A synthetic ChatGPT page and CDP port. `upload(name)` is ChatGPT's answer for one file:
// HTTP statuses for the file and processing requests, and the processing stream lines.
async function harness(t, { upload = () => ({}), edit = () => {}, withOff = true, clock } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-attach-"));
  const lease = await acquireHostLease(home);
  t.after(async () => { try { await lease.release(); } finally { await rm(home, { force: true, recursive: true }); } });
  const dom = new JSDOM(PAGE, { url: "https://chatgpt.com/", runScripts: "outside-only" });
  const { window } = dom;
  window.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10, left: 20, top: 30 });
  t.after(() => window.close());
  const { document } = window;
  edit(document);
  const composer = document.querySelector("#prompt-textarea");
  const send = document.querySelector('[data-testid="send-button"]');
  const tray = document.querySelector("[data-composer-attachments]");
  const state = { sends: 0, uploaded: [], removed: 0, mouse: [] };
  send.addEventListener("click", () => {
    state.sends++;
    const user = document.createElement("div");
    user.setAttribute("data-message-author-role", "user");
    user.textContent = composer.textContent;
    document.querySelector("main").append(user);
    composer.replaceChildren();
  });
  document.elementFromPoint = () => send;
  document.execCommand = (command, _ui, value) => {
    const range = document.getSelection().getRangeAt(0);
    range.deleteContents();
    if (command === "insertText") range.insertNode(document.createTextNode(value));
    return true;
  };
  const listeners = new Set();
  const emit = (method, params) => { for (const listener of [...listeners]) listener({}, method, params); };
  const bodies = new Map();
  let next = 0;
  const tile = name => {
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", name);
    const image = document.createElement("img");
    image.alt = name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove file");
    remove.addEventListener("click", () => { state.removed++; group.remove(); });
    group.append(image, remove);
    tray.append(group);
  };
  // A preview in an unnamed wrapper: only the image inside names the file.
  const card = name => {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-testid", "attachment-card");
    const image = document.createElement("img");
    image.alt = name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.setAttribute("aria-label", "Remove file");
    remove.addEventListener("click", () => { state.removed++; wrapper.remove(); });
    wrapper.append(image, remove);
    tray.append(wrapper);
  };
  const cdp = {
    attached: false,
    attach() { this.attached = true; },
    isAttached() { return this.attached; },
    on(event, listener) { assert.equal(event, "message"); listeners.add(listener); },
    async sendCommand(method, params) {
      if (method === "Network.enable") return {};
      if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
      if (method === "DOM.querySelector") return { nodeId: document.querySelector(params.selector) ? 2 : 0 };
      if (method === "DOM.setFileInputFiles") {
        assert.equal(params.nodeId, 2);
        for (const file of params.files) {
          const name = path.basename(file);
          state.uploaded.push(name);
          const answer = { create: 200, process: 200, lines: ['{"event":"file.processing.completed"}'], preview: true, ...upload(name) };
          const create = "r" + next++, process = "r" + next++;
          emit("Network.requestWillBeSent", { requestId: create, request: { method: "POST", url: "https://chatgpt.com/backend-api/files", postData: JSON.stringify({ file_name: name }) } });
          emit("Network.responseReceived", { requestId: create, response: { status: answer.create } });
          if (answer.create !== 200) continue;
          const show = answer.card ? card : tile;
          if (answer.preview) answer.late ? setTimeout(() => show(name), answer.late) : show(name);
          bodies.set(process, answer.lines.join("\n") + "\n");
          emit("Network.requestWillBeSent", { requestId: process, request: { method: "POST", url: "https://chatgpt.com/backend-api/files/process_upload_stream", postData: JSON.stringify({ file_name: name }) } });
          emit("Network.responseReceived", { requestId: process, response: { status: answer.process } });
          emit("Network.loadingFinished", { requestId: process });
        }
        return {};
      }
      if (method === "Network.streamResourceContent") return { bufferedData: Buffer.from(bodies.get(params.requestId) ?? "").toString("base64") };
      if (method === "Network.getResponseBody") return { body: bodies.get(params.requestId) ?? "", base64Encoded: false };
      if (method === "Input.dispatchMouseEvent") {
        state.mouse.push(params.type);
        if (params.type === "mouseReleased") send.click();
        return {};
      }
      throw new Error("unexpected " + method);
    },
  };
  if (withOff) cdp.off = (event, listener) => listeners.delete(listener);
  const page = {
    url: () => window.location.href,
    load: async () => {},
    focus: () => {},
    insertText: text => { composer.append(text); },
    evaluate: async (fn, args) => window.eval(`(${fn})(${JSON.stringify(args)})`),
    cdp,
  };
  const service = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, ...(clock ? { clock } : {}) });
  const files = async names => Promise.all(names.map(async name => {
    const file = path.join(home, name);
    await writeFile(file, "image bytes");
    return { path: file, mimeType: name.endsWith(".png") ? "image/png" : "image/jpeg" };
  }));
  return { service, state, document, tray, listeners, files };
}

test("images upload, are confirmed by processing and preview, and the message is sent once with them", async t => {
  const f = await harness(t);
  const attachments = await f.files(["akra-1-aa.png", "akra-2-bb.jpg"]);
  const result = await f.service.submit({ ...request, attachments });
  assert.equal(result.delivery, "host_acknowledged");
  assert.equal(result.reason, undefined);
  assert.deepEqual(f.state.uploaded, ["akra-1-aa.png", "akra-2-bb.jpg"]);
  assert.equal(f.state.sends, 1);
  assert.equal(f.state.removed, 0);
  assert.equal(f.listeners.size, 0);
  // The same request returns the stored outcome; nothing is uploaded or sent again.
  await f.service.submit({ ...request, attachments });
  assert.equal(f.state.uploaded.length, 2);
  assert.equal(f.state.sends, 1);
});

for (const [label, upload, reason] of [
  ["an upload limit", () => ({ create: 429 }), "upload_limited"],
  ["a failed processing event", () => ({ lines: ['{"event":"file.processing.failed"}'] }), "attachment_failed"],
  ["a processing stream without completion", () => ({ lines: ['{"event":"file.processing.started"}'] }), "attachment_failed"],
  ["a processing HTTP error", () => ({ process: 500 }), "attachment_failed"],
]) {
  test(`${label} is not sent, and this job's previews are removed`, async t => {
    const f = await harness(t, { upload });
    const result = await f.service.submit({ ...request, attachments: await f.files(["akra-1-aa.png"]) });
    assert.equal(result.delivery, "not_sent");
    assert.equal(result.reason, reason);
    assert.equal(f.state.sends, 0);
    assert.equal(f.tray.children.length, 0);
    assert.equal(f.listeners.size, 0);
  });
}

test("a processed upload without its preview is not sent", async t => {
  // A virtual clock: each sleep advances it at once, so the upload deadline passes quickly.
  let now = 0;
  const clock = { now: () => now, sleep: async ms => { now += ms; await new Promise(resolve => setImmediate(resolve)); } };
  const f = await harness(t, { upload: () => ({ preview: false }), clock });
  const result = await f.service.submit({ ...request, attachments: await f.files(["akra-1-aa.png"]) });
  assert.equal(result.delivery, "not_sent");
  assert.equal(result.reason, "attachment_unconfirmed");
  assert.equal(f.state.sends, 0);
});

test("a composer without an image input, or a CDP port without off, sends nothing", async t => {
  const missing = await harness(t, { edit: document => document.querySelector('input[type="file"]').remove() });
  const first = await missing.service.submit({ ...request, attachments: await missing.files(["akra-1-aa.png"]) });
  assert.equal(first.reason, "attachment_unavailable");
  assert.equal(missing.state.uploaded.length, 0);
  assert.equal(missing.state.sends, 0);
  const noOff = await harness(t, { withOff: false });
  const second = await noOff.service.submit({ ...request, attachments: await noOff.files(["akra-1-aa.png"]) });
  assert.equal(second.reason, "attachment_unavailable");
  assert.equal(noOff.state.uploaded.length, 0);
});

test("an image that is not this job's blocks the send", async t => {
  const f = await harness(t);
  const attachments = await f.files(["akra-1-aa.png"]);
  const original = f.tray.append.bind(f.tray);
  // A stray preview appears beside this job's own one.
  f.tray.append = (...nodes) => {
    original(...nodes);
    if (!f.tray.querySelector('img[alt="other.png"]')) {
      const stray = f.document.createElement("img");
      stray.alt = "other.png";
      original(stray);
    }
  };
  const result = await f.service.submit({ ...request, attachments });
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.state.sends, 0);
});

test("a preview in an unnamed wrapper is sent with, and removed as, this job's file", async t => {
  const sent = await harness(t, { upload: () => ({ card: true }) });
  const ok = await sent.service.submit({ ...request, attachments: await sent.files(["akra-1-aa.png"]) });
  assert.equal(ok.delivery, "host_acknowledged");
  const failed = await harness(t, { upload: () => ({ card: true, lines: ['{"event":"file.processing.failed"}'] }) });
  const result = await failed.service.submit({ ...request, attachments: await failed.files(["akra-1-aa.png"]) });
  assert.equal(result.reason, "attachment_failed");
  assert.equal(failed.state.removed, 1);
  assert.equal(failed.tray.children.length, 0);
});

test("a preview that appears after another file failed is removed too", async t => {
  // The first file hits the upload limit at once; the second file's preview appears during cleanup.
  const f = await harness(t, { upload: name => name.startsWith("akra-1") ? { create: 429 } : { late: 400 } });
  const result = await f.service.submit({ ...request, attachments: await f.files(["akra-1-aa.png", "akra-2-bb.png"]) });
  assert.equal(result.reason, "upload_limited");
  assert.equal(f.state.sends, 0);
  // Past the late preview's time: nothing of this job is left in the composer.
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(f.tray.children.length, 0);
});

test("an unsent job removes only its own preview, never a neighbour's in the same tray", async t => {
  const f = await harness(t, { upload: () => ({ lines: ['{"event":"file.processing.failed"}'] }) });
  // The user's own attachment is already in the tray, as a labeled tile with a remove button.
  const group = f.document.createElement("div");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "user.png");
  const remove = f.document.createElement("button");
  remove.setAttribute("aria-label", "Remove file");
  group.append(remove);
  f.tray.append(group);
  const result = await f.service.submit({ ...request, attachments: await f.files(["akra-1-aa.png"]) });
  assert.equal(result.delivery, "not_sent");
  assert.deepEqual([...f.tray.children].map(node => node.getAttribute("aria-label")), ["user.png"]);
});

test("a file card without an image that is not this job's blocks the send", async t => {
  const f = await harness(t);
  const attachments = await f.files(["akra-1-aa.png"]);
  const original = f.tray.append.bind(f.tray);
  f.tray.append = (...nodes) => {
    original(...nodes);
    if (!f.tray.querySelector('[data-testid="attachment-card"]')) {
      const card = f.document.createElement("div");
      card.setAttribute("data-testid", "attachment-card");
      card.textContent = "report.pdf";
      original(card);
    }
  };
  const result = await f.service.submit({ ...request, attachments });
  assert.equal(result.delivery, "not_sent");
  assert.equal(f.state.sends, 0);
});

test("attachments are checked before any page work", async t => {
  const f = await harness(t);
  const [good] = await f.files(["akra-1-aa.png"]);
  for (const bad of [
    "not a list",
    [{ path: "relative.png", mimeType: "image/png" }],
    [{ ...good, mimeType: "image/jpeg" }],
    [good, good],
    [{ path: path.join(path.dirname(good.path), "x.txt"), mimeType: "text/plain" }],
    Array.from({ length: 11 }, (_, i) => ({ path: path.join(path.dirname(good.path), `a${i}.png`), mimeType: "image/png" })),
  ]) assert.throws(() => f.service.submit({ ...request, attachments: bad }), /CHAT_REQUEST_INVALID/);
  await assert.rejects(f.service.submit({ ...request, requestId: "missing",
    attachments: [{ path: path.join(path.dirname(good.path), "gone.png"), mimeType: "image/png" }] }), /CHAT_REQUEST_INVALID/);
  assert.equal(f.state.uploaded.length, 0);
});

test("name patterns accept ChatGPT's numeric suffix and nothing else", () => {
  const pattern = attachmentNamePattern("akra-1-aa.png");
  assert.ok(pattern.test("akra-1-aa.png"));
  assert.ok(pattern.test("akra-1-aa(20261207-101010).png"));
  assert.ok(!pattern.test("akra-1-aa2.png"));
  assert.ok(!pattern.test("xakra-1-aa.png"));
  assert.equal(readAttachments(undefined).length, 0);
});
