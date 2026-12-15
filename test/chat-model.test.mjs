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
// Same behavioral model, with the live December 2026 slider nesting.
fixtures.powerNested = fixtures.power
  .replace('<div role="menuitem" id="power" aria-label="Power" aria-describedby="status" tabindex="-1"><div data-model-picker-power-slider></div></div>',
    '<div data-model-picker-power-slider><div role="menuitem" id="power" aria-label="Power" aria-describedby="status" tabindex="-1"><div id="power-track"></div></div></div>')
  .replace('document.querySelector("[data-model-picker-power-slider]").innerHTML', 'document.querySelector("#power-track").innerHTML');
const request = { requestId: "job", session: { mode: "new" }, instruction: "fixture", maxResumes: 0 };
const connector = { name: "Akra Tunnel", appId: "asdk_app_tunnel" };

// Runs the shipped page functions in a behavioral picker fixture. No real page, account or model turn is used.
// CDP input lands where its point hits: each element has its own 10px column.
// pressOpens: the picker control acts on the press, as the ChatGPT page's menu did on 2026-12-06.
async function harness(t, variant, { cdp = true, options = {}, hooks = {}, pressOpens = false } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), "akra-core-model-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const lease = await acquireHostLease(home);
  const dom = new JSDOM(fixtures[variant], { url: "https://chatgpt.com/", runScripts: "dangerously" });
  const { window } = dom;
  t.after(() => window.close());
  const { document } = window;
  const all = () => [...document.querySelectorAll("*")];
  window.HTMLElement.prototype.getBoundingClientRect = function () { return { width: 10, height: 10, left: all().indexOf(this) * 10, top: 0 }; };
  document.elementFromPoint = x => all()[Math.floor(x / 10)] ?? null;
  const composer = document.querySelector("#prompt-textarea");
  const state = { sends: 0, inserted: [], input: [], events: [], keyTargets: [], loads: [], takeover: false, gated: false };
  document.addEventListener("keydown", event => state.keyTargets.push({ key: event.key, id: event.target.id }), { capture: true });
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
    url() { const url = window.location.href; hooks.afterUrl?.({ state, dom, window, document }); return url; },
    load: async url => { state.loads.push(url); assert.equal(url, "https://chatgpt.com/"); },
    focus: () => {},
    assertActive() { if (state.takeover) throw new Error("PAGE_TAKEOVER"); },
    insertText: text => { state.inserted.push(text); composer.append(text); },
    // The result is serialized, as it crosses from the renderer.
    evaluate: async (fn, args) => {
      const result = JSON.parse(JSON.stringify(window.eval(`(${fn})(${JSON.stringify(args)})`)));
      await hooks.afterEvaluate?.({ fn, args, result, dom, window, document, state });
      return result;
    },
  };
  if (cdp) page.cdp = { attached: false, on() {},
    attach() { state.input.push("attach"); this.attached = true; },
    isAttached() { return this.attached; },
    async sendCommand(method, params) {
      if (!this.attached) throw new Error("NOT_ATTACHED");
      state.input.push([method, params.type, params.key].filter(Boolean).join(":"));
      state.events.push({ method, type: params.type, key: params.key, url: window.location.href, takeover: state.takeover, gated: state.gated });
      if (method === "Input.dispatchMouseEvent" && (params.type === "mouseReleased" || params.type === "mousePressed")) {
        const target = document.elementFromPoint(params.x, params.y);
        const onPress = pressOpens && target?.getAttribute("aria-haspopup") === "menu";
        if (onPress === (params.type === "mousePressed")) target?.click();
      }
      if (method === "Input.dispatchKeyEvent" && params.type === "keyDown") {
        (document.activeElement ?? document.body).dispatchEvent(new window.KeyboardEvent("keydown", { key: params.key, bubbles: true }));
      }
      await hooks.afterCommand?.({ method, params, dom, window, document, state });
    } };
  const host = new ChatSessionService({ home, lease, pageFor: () => page, readinessMs: 0, ...options });
  const picked = () => [...document.querySelectorAll('[role="menuitemradio"]')].findIndex(row => row.getAttribute("aria-checked") === "true") + 1;
  const level = () => Number(document.querySelector('[role="slider"]').getAttribute("aria-valuenow"));
  const open = () => !document.querySelector('[role="menu"]').hidden;
  return { host, state, window, picked, level, open, dom, page, home, lease };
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

test("power picker: a nested keyboard owner confirms the requested level before one send", async t => {
  const f = await harness(t, "powerNested");
  const result = await f.host.submit({ ...request, model: "position:1", effort: 3 });
  assert.deepEqual([result.delivery, result.reason, f.level(), f.state.sends, f.open()], ["host_acknowledged", undefined, 3, 1, false]);
  assert.equal(keys(f.state.input, "ArrowRight"), 2);
  assert.ok(f.state.keyTargets.some(target => target.key === "ArrowRight" && target.id === "power"));
  assert.ok(onlyTrustedPicks(f.state.input));
});

test("power picker: ambiguous nested keyboard owners fail closed before typing", async t => {
  const f = await harness(t, "powerNested");
  const doc = f.window.document;
  const other = doc.createElement("div");
  other.setAttribute("role", "menuitem");
  other.setAttribute("tabindex", "0");
  doc.querySelector("[data-model-picker-power-slider]").append(other);
  const result = await f.host.submit({ ...request, model: "position:1", effort: 2 });
  assert.deepEqual([result.delivery, result.reason, f.state.sends, f.state.inserted.length], ["not_sent", "model_unavailable", 0, 0]);
});

test("a picker that opens on the press is still picked, closed and sent once", async t => {
  const f = await harness(t, "power", { pressOpens: true });
  const result = await f.host.submit({ ...request, model: "position:1", effort: 4 });
  assert.deepEqual([result.delivery, result.reason], ["host_acknowledged", undefined]);
  assert.deepEqual([f.picked(), f.level(), f.open(), f.state.sends], [1, 4, false, 1]);
  assert.ok(onlyTrustedPicks(f.state.input), f.state.input.join());
});

test("Escape closes a picker that covers its own trigger and keeps the selected effort", async t => {
  const f = await harness(t, "powerNested");
  const doc = f.window.document;
  const control = doc.querySelector("[aria-controls=picker]");
  const menu = doc.querySelector("#picker");
  const hit = doc.elementFromPoint;
  doc.elementFromPoint = x => {
    const element = hit(x);
    return element === control && !menu.hidden ? menu : element;
  };
  control.click();
  const owner = doc.querySelector("#power");
  owner.focus();
  for (const key of ["ArrowRight", "Escape"]) {
    owner.dispatchEvent(new f.window.KeyboardEvent("keydown", { key, bubbles: true }));
  }
  assert.deepEqual([f.picked(), f.level(), f.open()], [1, 2, false]);

  const result = await f.host.submit({ ...request, model: "position:1", effort: 2 });

  assert.deepEqual([result.delivery, f.picked(), f.level(), f.open(), f.state.sends], ["host_acknowledged", 1, 2, false, 1]);
  assert.deepEqual(f.state.events.filter(event => event.key).map(event => [event.type, event.key]),
    [["keyDown", "Escape"], ["keyUp", "Escape"]]);
});

test("a trigger replaced while Escape closes the picker does not receive key release or Send", async t => {
  const f = await harness(t, "power", { hooks: { afterCommand({ params, document }) {
    if (params.type !== "keyDown" || params.key !== "Escape") return;
    const control = document.querySelector("[aria-controls=picker]");
    control.replaceWith(control.cloneNode(true));
  } } });
  const result = await f.host.submit({ ...request, model: "position:1", effort: 1 });
  assert.deepEqual([result.delivery, result.reason, f.state.sends, f.state.inserted.length], ["not_sent", "model_unconfirmed", 0, 0]);
  assert.deepEqual(f.state.events.filter(event => event.key).map(event => [event.type, event.key]), [["keyDown", "Escape"]]);
});

// Live 2026-12-12: the trigger's label changed width between the read and the click, so its centre moved 2.3px.
// Each moved read shifts the same trigger one 10px column right, as a wider label would.
const movingTrigger = moves => ({ afterEvaluate({ args, result, document }) {
  if (moves.left <= 0 || args.action !== "read" || result.open !== false) return;
  moves.left--;
  const control = document.querySelector("[aria-controls=picker]");
  control.before(document.createElement("span"));
} });

test("a trigger that moves before the press is hovered again and clicked once where it held", async t => {
  const moves = { left: 2 };
  const f = await harness(t, "power", { hooks: movingTrigger(moves), options: { readinessMs: 5_000 } });
  const result = await f.host.submit({ ...request, model: "position:1", effort: 3 });
  assert.deepEqual([result.delivery, result.reason, f.level(), f.open(), f.state.sends], ["host_acknowledged", undefined, 3, false, 1]);
  assert.equal(moves.left, 0);
  const mouse = f.state.events.filter(event => event.method === "Input.dispatchMouseEvent").map(event => event.type);
  // The first move comes after the opening read, the second during the first hover: two hovers, then one press.
  assert.deepEqual(mouse.slice(0, 4), ["mouseMoved", "mouseMoved", "mousePressed", "mouseReleased"]);
  assert.ok(onlyTrustedPicks(f.state.input), f.state.input.join());
});

for (const readinessMs of [0, 1_000]) {
  test(`a trigger that never holds still is not pressed and nothing is typed (readiness ${readinessMs}ms)`, async t => {
    const clock = { at: 0, now: () => clock.at, async sleep(ms) { clock.at += ms; } };
    const f = await harness(t, "power", { hooks: movingTrigger({ left: Infinity }), options: { clock, readinessMs } });
    const result = await f.host.submit({ ...request, model: "position:1", effort: 3 });
    assert.deepEqual([result.delivery, result.reason, f.state.sends, f.state.inserted.length], ["not_sent", "model_unconfirmed", 0, 0]);
    assert.deepEqual(f.state.events.filter(event => event.type === "mousePressed" || event.type === "mouseReleased"), []);
    // Each retry waits on the clock, so a frozen page ends at the readiness deadline.
    assert.equal(clock.at, readinessMs);
    assert.equal(f.state.events.filter(event => event.type === "mouseMoved").length, 1 + readinessMs / 200);
  });
}

test("a trigger redrawn by its own press is released on the same element and picked once", async t => {
  let moved = false;
  const f = await harness(t, "power", { pressOpens: true, hooks: { afterCommand({ params, document }) {
    if (moved || params.type !== "mousePressed") return;
    moved = true;
    document.querySelector("[aria-controls=picker]").before(document.createElement("span"));
  } } });
  const result = await f.host.submit({ ...request, model: "position:1", effort: 4 });
  assert.ok(moved);
  assert.deepEqual([result.delivery, result.reason, f.level(), f.open(), f.state.sends], ["host_acknowledged", undefined, 4, false, 1]);
  const [pressed, released] = f.state.events.filter(event => event.type === "mousePressed" || event.type === "mouseReleased");
  assert.deepEqual([pressed.type, released.type], ["mousePressed", "mouseReleased"]);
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
  // A position never names a test id row, so a dropdown page refuses a position choice instead of picking another model.
  for (const [variant, choice] of [["power", { model: "position:9" }], ["dropdown", { model: "model-switcher-gpt-6-locked" }],
    ["dropdown", { effort: 3 }], ["power", { effort: 7 }], ["dropdown", { model: "position:1", effort: 1 }]]) {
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

const otherConversation = "https://chatgpt.com/c/00000000-0000-4000-8000-000000000002";
for (const trigger of ["mouseMoved", "mousePressed"]) {
  test("picker mouse input stops after navigation at " + trigger, async t => {
    let changed = false;
    const f = await harness(t, "dropdown", { hooks: { afterCommand({ params, dom }) {
      if (!changed && params.type === trigger) { changed = true; dom.reconfigure({ url: otherConversation }); }
    } } });
    const choice = { ...request, model: "model-switcher-gpt-6-thinking" };
    const result = await f.host.submit(choice);
    assert.ok(changed);
    assert.equal(result.delivery, "not_sent");
    assert.deepEqual(f.state.events.filter(event => event.url !== "https://chatgpt.com/"), []);
    const before = f.state.events.length;
    await f.host.submit(choice);
    assert.equal(f.state.events.length, before);
    assert.equal(f.state.inserted.length, 0);
  });
}
test("a replaced or covered picker target at the same point cannot click another action", async t => {
  for (const replacement of ["overlay", "clone"]) {
    let changed = false, wrongClicks = 0;
    const f = await harness(t, "dropdown", { hooks: { afterCommand({ params, document }) {
      if (changed || params.type !== "mouseMoved") return;
      changed = true;
      const control = document.querySelector("#switcher");
      const wrong = replacement === "clone" ? control.cloneNode(true) : document.createElement("button");
      wrong.addEventListener("click", () => wrongClicks++);
      if (replacement === "clone") control.replaceWith(wrong);
      else { document.body.append(wrong); document.elementFromPoint = () => wrong; }
    } } });
    const choice = { ...request, model: "model-switcher-gpt-6-thinking" };
    const result = await f.host.submit(choice);
    assert.ok(changed);
    assert.equal(wrongClicks, 0, replacement);
    assert.equal(result.delivery, "not_sent");
    const before = f.state.events.length;
    await f.host.submit(choice);
    assert.equal(f.state.events.length, before);
  }
});
test("effort key release stops after navigation", async t => {
  let changed = false;
  const f = await harness(t, "dropdown", { hooks: { afterCommand({ params, dom }) {
    if (!changed && params.type === "keyDown" && params.key === "ArrowRight") {
      changed = true; dom.reconfigure({ url: otherConversation });
    }
  } } });
  const result = await f.host.submit({ ...request, effort: 2 });
  assert.ok(changed);
  assert.equal(result.delivery, "not_sent");
  assert.deepEqual(f.state.events.filter(event => event.url !== "https://chatgpt.com/"), []);
});
test("effort keys require the original focused slider owner", async t => {
  let changed = false;
  const f = await harness(t, "dropdown", { hooks: { afterEvaluate({ args, document }) {
    if (!changed && args.action === "focus_effort") {
      changed = true;
      const wrong = document.createElement("button"); wrong.id = "different-focus"; document.body.append(wrong); wrong.focus();
    }
  } } });
  const result = await f.host.submit({ ...request, effort: 2 });
  assert.ok(changed);
  assert.equal(result.delivery, "not_sent");
  assert.deepEqual(f.state.keyTargets.filter(entry => entry.key !== "Escape"), []);
});
for (const trigger of ["mouseMoved", "mousePressed", "keyDown"]) {
  test("takeover stops picker input after " + trigger, async t => {
    let changed = false;
    const f = await harness(t, "dropdown", { hooks: { afterCommand({ params, state }) {
      if (!changed && params.type === trigger) { changed = true; state.takeover = true; }
    } } });
    const choice = { ...request, effort: 2 };
    const result = await f.host.submit(choice);
    assert.ok(changed);
    assert.equal(result.delivery, "not_sent");
    assert.deepEqual(f.state.events.filter(event => event.takeover), []);
    const before = f.state.events.length;
    await f.host.submit(choice);
    assert.equal(f.state.events.length, before);
  });
}
const showWorkGate = ({ document, state }) => {
  state.gated = true;
  document.body.insertAdjacentHTML("beforeend", '<section><button>Stay in Chat 24</button><button>Continue in Work <kbd>Return</kbd></button></section>');
};
for (const trigger of ["mouseMoved", "mousePressed", "keyDown", "focus_effort"]) {
  test("a same-URL Work card stops picker input after " + trigger, async t => {
    const hooks = {
      afterCommand(context) { if (!context.state.gated && context.params.type === trigger) showWorkGate(context); },
      afterEvaluate(context) { if (!context.state.gated && context.args.action === trigger) showWorkGate(context); },
    };
    const f = await harness(t, "dropdown", { hooks });
    const choice = { ...request, effort: 2 };
    const result = await f.host.submit(choice);
    assert.equal(f.state.gated, true);
    assert.deepEqual([result.delivery, result.phase, result.reason], ["not_sent", "blocked", "chat_work_handoff"]);
    assert.deepEqual(f.state.events.filter(event => event.gated), []);
    assert.equal(f.state.inserted.length, 0);
    const before = f.state.events.length;
    await f.host.submit(choice);
    assert.equal(f.state.events.length, before);
  });
}
test("models respects lease ownership, page gates and takeover before navigation", async t => {
  const f = await harness(t, "dropdown");
  let pages = 0;
  const foreignHost = new ChatSessionService({ home: f.home, pageFor() { pages++; return f.page; } });
  await assert.rejects(foreignHost.models("listing"), /CHAT_HOST_BUSY/);
  await f.lease.release();
  await assert.rejects(f.host.models("listing"), /CHAT_HOST_BUSY/);
  assert.equal(pages, 0);
  assert.deepEqual(f.state.input, []);
  const g = await harness(t, "dropdown");
  showWorkGate({ document: g.window.document, state: g.state });
  assert.equal(await g.host.models("listing"), null);
  assert.deepEqual(g.state.events, []);
  const h = await harness(t, "dropdown", { hooks: { afterUrl({ state }) { state.takeover = true; } } });
  h.dom.reconfigure({ url: "https://example.invalid/" });
  await assert.rejects(h.host.models("listing"), /PAGE_TAKEOVER/);
  assert.deepEqual(h.state.loads, []);
});
test("models stops after picker navigation and never sends a closing key to another conversation", async t => {
  let changed = false;
  const f = await harness(t, "dropdown", { hooks: { afterCommand({ params, dom }) {
    if (!changed && params.type === "mouseMoved") { changed = true; dom.reconfigure({ url: otherConversation }); }
  } } });
  assert.equal(await f.host.models("listing"), null);
  assert.ok(changed);
  assert.deepEqual(f.state.events.filter(event => event.url !== "https://chatgpt.com/"), []);
});

async function legacyPicker(t, { labels = ["GPT-6 Sol", "GPT-6", "GPT-6 Astra"], owned = true, disabled = false } = {}) {
  const f = await harness(t, "powerNested");
  const doc = f.window.document;
  const trigger = doc.createElement("div");
  trigger.id = "older";
  trigger.setAttribute("role", "menuitem");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.textContent = owned ? "구형 모델" : "Older models";
  doc.querySelector("#advanced").append(trigger);
  trigger.onclick = () => {
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", "portal");
    const menu = doc.createElement("div");
    menu.id = "portal";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-labelledby", owned ? trigger.id : "other");
    doc.body.append(menu);
    for (const label of labels) {
      const item = doc.createElement("div");
      item.setAttribute("role", "menuitemradio");
      item.setAttribute("aria-disabled", String(disabled));
      item.textContent = label;
      menu.append(item);
      item.onclick = () => {
        f.clicked = label;
        menu.remove();
        trigger.setAttribute("aria-expanded", "false");
        const row = doc.querySelector("#advanced").children[1];
        row.textContent = label === "GPT-6" ? "6" : label;
        row.click();
      };
    }
  };
  return f;
}

const legacyHigh = { ...request, model: "legacy:gpt-6", effort: 2 };
test("legacy GPT-6 High uses only the exact owned portal row and confirms the simple view", async t => {
  const f = await legacyPicker(t);
  assert.equal((await f.host.submit(legacyHigh)).delivery, "host_acknowledged");
  assert.deepEqual([f.clicked, f.level(), f.open(), f.state.sends], ["GPT-6", 2, false, 1]);
});
test("legacy GPT-6 refuses siblings, ambiguous, disabled and unrelated portal rows", async t => {
  for (const options of [{ labels: ["6", "GPT-6"] }, { labels: ["GPT-6 Sol", "GPT-6.3"] }, { labels: ["GPT-6", "GPT-6"] }, { disabled: true }, { owned: false }]) {
    const f = await legacyPicker(t, options);
    const failures = [];
    f.page.pickerFailure = (...args) => failures.push(args);
    assert.equal((await f.host.submit(legacyHigh)).reason, "model_unavailable");
    assert.deepEqual(failures, [["legacy_row", "model_unavailable"]]);
    assert.deepEqual([f.clicked, f.state.inserted, f.state.sends], [undefined, [], 0]);
  }
});
test("legacy GPT-6 refuses a renamed High tick even at the requested position", async t => {
  const f = await legacyPicker(t);
  const doc = f.window.document;
  doc.addEventListener("keydown", () => {
    doc.querySelector("#level").textContent = doc.querySelector("#status").textContent = "Medium";
  });
  assert.equal((await f.host.submit(legacyHigh)).reason, "model_unconfirmed");
  assert.deepEqual(f.state.inserted, []);
});

test("compact legacy row 6 requires an exact High announcement at position 2", async t => {
  for (const name of ["6 High", "6 높음", "6 Extra High", "6 Sol High", "6.2 High"]) {
    const f = await legacyPicker(t, { labels: ["GPT-6 Sol", "6", "GPT-6 Astra"] });
    const doc = f.window.document;
    const failures = [];
    f.page.pickerFailure = (...args) => failures.push(args);
    doc.addEventListener("keydown", () => {
      doc.querySelector("#level").textContent = doc.querySelector("#status").textContent = name;
    });
    const result = await f.host.submit(legacyHigh);
    const allowed = name === "6 High" || name === "6 높음";
    assert.equal(f.clicked, "6");
    assert.equal(f.state.sends, Number(allowed));
    assert.equal(result.delivery, allowed ? "host_acknowledged" : "not_sent");
    assert.deepEqual(failures, allowed ? [] : [["legacy_high", "model_unconfirmed"]]);
  }
});
