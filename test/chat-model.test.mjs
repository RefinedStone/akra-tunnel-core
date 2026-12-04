import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { acquireHostLease, ChatSessionService } from "../chat.mjs";

const fixtures = {
  power: await readFile(new URL("./fixtures/chat-picker-power.html", import.meta.url), "utf8"),
  dropdown: await readFile(new URL("./fixtures/chat-picker-dropdown.html", import.meta.url), "utf8"),
};
const request = { requestId: "job", session: { mode: "new" }, instruction: "fixture", maxResumes: 0 };
const connector = { name: "Akra Tunnel", appId: "asdk_app_tunnel" };

// Runs the shipped page functions in a behavioral picker fixture. No real page, account or model turn is used.
// CDP input lands where its point hits: each element has its own 10px column.
async function harness(t, variant, { cdp = true, options = {} } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-model-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const lease = await acquireHostLease(home);
  const { window } = new JSDOM(fixtures[variant], { url: "https://chatgpt.com/", runScripts: "dangerously" });
  t.after(() => window.close());
  const { document } = window;
  const all = () => [...document.querySelectorAll("*")];
  window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 10, height: 10, left: all().indexOf(this) * 10, top: 0 }; };
  document.elementFromPoint = x => all()[Math.floor(x / 10)] ?? null;
  const composer = document.querySelector("#prompt-textarea");
  const state = { sends: 0, inserted: [], input: [] };
  document.execCommand = (command, _show, value) => {
    assert.equal(command, "insertText");
    state.inserted.push(value);
    const range = document.getSelection().getRangeAt(0);
    range.deleteContents();
    range.insertNode(document.createTextNode(value));
    return true;
  };
  document.querySelector('[data-testid="send-button"]').addEventListener("click", event => {
    event.preventDefault();
    state.sends++;
    const turn = document.createElement("div");
    turn.setAttribute("data-message-author-role", "user");
    turn.textContent = composer.textContent;
    composer.replaceChildren();
    document.body.append(turn);
  });
  const page = {
    url: () => window.location.href,
    load: async url => assert.equal(url, "https://chatgpt.com/"),
    focus: () => {},
    insertText: text => { state.inserted.push(text); composer.append(text); },
    // The result is serialized, as it crosses from the renderer.
    evaluate: async (fn, args) => JSON.parse(JSON.stringify(window.eval(`(${fn})(${JSON.stringify(args)})`))),
  };
  if (cdp) page.cdp = { attached: false, on() {},
    attach() { state.input.push("attach"); this.attached = true; },
    isAttached() { return this.attached; },
    async sendCommand(method, params) {
      if (!this.attached) throw new Error("NOT_ATTACHED");
      state.input.push([method, params.type, params.key].filter(Boolean).join(":"));
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") document.elementFromPoint(params.x, params.y)?.click();
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") {
        (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: params.key, bubbles: true }));
      }
    } };
  const host = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, ...options });
  const picked = () => [...document.querySelectorAll('[role="menuitemradio"]')].findIndex(row => row.getAttribute("aria-checked") === "true") + 1;
  const level = () => Number(document.querySelector('[role="slider"]').getAttribute("aria-valuenow"));
  const open = () => !document.querySelector('[role="menu"]').hidden;
  return { host, state, window, picked, level, open };
}

// Every CDP command is a mouse event or an arrow or Escape key. Text never goes through CDP input.
const onlyTrustedPicks = input => input.every(entry => entry === "attach" || /^Input\.dispatchMouseEvent:mouse(Moved|Pressed|Released)$/.test(entry)
  || /^Input\.dispatchKeyEvent:key(Down|Up):(ArrowLeft|ArrowRight|Escape)$/.test(entry));
const keys = (input, key) => input.filter(entry => entry === "Input.dispatchKeyEvent:keyDown:" + key).length;
const clicks = input => input.filter(entry => entry === "Input.dispatchMouseEvent:mouseReleased").length;

test("power picker: a row behind the view toggle and a slider position are picked, confirmed, closed and then sent once", async t => {
  const f = await harness(t, "power");
  const result = await f.host.submit({ ...request, model: "position:3", effort: 3 });
  assert.deepEqual([result.delivery, result.reason], ["host_acknowledged", undefined]);
  assert.deepEqual([f.picked(), f.level(), f.open(), f.state.sends], [3, 3, false, 1]);
  // Open, view toggle, row and trusted Send: four clicks. Two steps right, then Escape.
  assert.deepEqual([clicks(f.state.input), keys(f.state.input, "ArrowRight"), keys(f.state.input, "Escape")], [4, 2, 1]);
  assert.ok(onlyTrustedPicks(f.state.input), f.state.input.join());
  assert.equal(f.state.inserted.length, 1);
  assert.match(f.state.inserted[0], /^\[akra-chat:[a-f0-9-]+\]\n\nfixture$/);
});

test("dropdown picker: a test id row is picked, the closed menu is reopened, the effort is set and the draft is sent once", async t => {
  const f = await harness(t, "dropdown");
  const result = await f.host.submit({ ...request, model: "model-switcher-gpt-6-thinking", effort: 2 });
  assert.equal(result.delivery, "host_acknowledged");
  assert.deepEqual([f.picked(), f.level(), f.open(), f.state.sends], [2, 2, false, 1]);
  assert.deepEqual([clicks(f.state.input), keys(f.state.input, "ArrowRight")], [4, 1]);
  assert.ok(onlyTrustedPicks(f.state.input), f.state.input.join());
});

test("a model or effort that cannot be picked is not_sent with no draft and a closed picker", async t => {
  for (const [variant, choice] of [["power", { model: "position:9" }], ["dropdown", { model: "model-switcher-gpt-6-locked" }],
    ["dropdown", { effort: 3 }], ["power", { effort: 7 }]]) {
    const f = await harness(t, variant);
    const result = await f.host.submit({ ...request, ...choice });
    assert.deepEqual([result.delivery, result.reason], ["not_sent", "model_unavailable"], JSON.stringify(choice));
    assert.deepEqual([f.state.sends, f.state.inserted.length, f.open()], [0, 0, false], JSON.stringify(choice));
    assert.equal(keys(f.state.input, "ArrowRight") + keys(f.state.input, "ArrowLeft"), 0);
  }
});

test("a pick that does not read back, a slider that skips, or a picker that stays open is not_sent with zero sends", async t => {
  const cases = [
    ["power", { ignoreRows: true }, { model: "position:2" }],
    ["dropdown", { ignoreRows: true }, { model: "model-switcher-gpt-6-thinking" }],
    ["power", { step: 2 }, { effort: 2 }],
    ["dropdown", { stuck: true }, { effort: 0 }],
  ];
  for (const [variant, knobs, choice] of cases) {
    const f = await harness(t, variant);
    Object.assign(f.window.fixture, knobs);
    const result = await f.host.submit({ ...request, ...choice });
    assert.deepEqual([result.delivery, result.reason], ["not_sent", "model_unconfirmed"], JSON.stringify(knobs));
    assert.deepEqual([f.state.sends, f.state.inserted.length], [0, 0], JSON.stringify(knobs));
    // A stored refusal is returned again and never retried.
    assert.equal((await f.host.submit({ ...request, ...choice })).reason, "model_unconfirmed");
    assert.equal(f.state.sends, 0);
  }
});

test("Pro is refused on a connector turn before any app is typed, and allowed without tools", async t => {
  const f = await harness(t, "dropdown");
  const refused = await f.host.submit({ ...request, connector, model: "model-switcher-gpt-6-pro" });
  assert.deepEqual([refused.delivery, refused.reason, f.state.sends, f.state.inserted.length, f.open()], ["not_sent", "model_unavailable", 0, 0, false]);
  const g = await harness(t, "dropdown");
  assert.equal((await g.host.submit({ ...request, model: "model-switcher-gpt-6-pro" })).delivery, "host_acknowledged");
  assert.equal(g.state.sends, 1);
});

test("without model and effort the submit keeps the model and only performs its trusted send", async t => {
  const f = await harness(t, "power");
  const result = await f.host.submit(request);
  assert.deepEqual([result.delivery, f.state.sends, f.picked(), f.open()], ["host_acknowledged", 1, 1, false]);
  assert.deepEqual(f.state.input, ["attach", "Input.dispatchMouseEvent:mouseMoved", "Input.dispatchMouseEvent:mousePressed", "Input.dispatchMouseEvent:mouseReleased"]);
  // The same request ID with a choice is a different request.
  await assert.rejects(f.host.submit({ ...request, effort: 2 }), /CHAT_REQUEST_CONFLICT/);
});

test("a choice without CDP or with invalid values is refused before anything is typed", async t => {
  const f = await harness(t, "power", { cdp: false });
  const result = await f.host.submit({ ...request, model: "position:2" });
  assert.deepEqual([result.delivery, result.reason, f.state.sends, f.state.inserted.length], ["not_sent", "model_unavailable", 0, 0]);
  for (const bad of [{ model: "GPT-6 Sol" }, { model: "position:0" }, { model: 2 }, { effort: -1 }, { effort: 1.5 }, { effort: "high" }]) {
    assert.throws(() => f.host.submit({ ...request, requestId: "other", ...bad }), /CHAT_REQUEST_INVALID/, JSON.stringify(bad));
  }
});

test("models() reads rows and effort positions in both variants and leaves the picker closed and unchanged", async t => {
  const f = await harness(t, "power");
  assert.deepEqual(await f.host.models("list"), {
    models: [{ id: "position:1", label: "Default", selected: true }, { id: "position:2", label: "GPT-6 Sol", selected: false },
      { id: "position:3", label: "GPT-6 Astra", selected: false }],
    efforts: [0, 1, 2, 3, 4].map(value => ({ value, available: true, selected: value === 1, ...(value === 1 ? { label: "Medium" } : {}) })),
  });
  assert.deepEqual([f.picked(), f.level(), f.open(), clicks(f.state.input), keys(f.state.input, "Escape")], [1, 1, false, 1, 1]);
  const g = await harness(t, "dropdown");
  const read = await g.host.models("list");
  assert.deepEqual(read.models.map(row => row.id), ["model-switcher-gpt-6-instant", "model-switcher-gpt-6-thinking", "model-switcher-gpt-6-pro"]);
  assert.deepEqual(read.efforts.map(level => level.available), [true, true, true, false]);
  assert.deepEqual([g.picked(), g.open()], [1, false]);
  assert.equal(await (await harness(t, "power", { cdp: false })).host.models("list"), null);
});

test("models() waits within readinessMs for a picker that mounts late, and gives null when it never does", async t => {
  let mount = () => {};
  const clock = { at: 0, now: () => clock.at, async sleep(ms) { clock.at += ms; mount(); } };
  const f = await harness(t, "power", { options: { clock, readinessMs: 1_000 } });
  const control = f.window.document.querySelector("[aria-controls=picker]");
  control.remove();
  mount = () => { if (clock.at >= 400) f.window.document.querySelector("form").append(control); };
  const read = await f.host.models("list");
  assert.equal(read.models.length, 3);
  assert.deepEqual([clock.at, f.open()], [400, false]);
  mount = () => {};
  control.remove();
  assert.equal(await f.host.models("list"), null);
  assert.equal(clock.at, 1_400);
});
