import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { observeCloudConversation, observeDiscoveryRateLimits, sendContinuationInput } from "../legacy/index.mjs";

const id = "00000000-0000-4000-8000-000000000001";
const user = "00000000-0000-4000-8000-000000000002";
const answer = "00000000-0000-4000-8000-000000000003";
const chatUrl = "https://chatgpt.com/c/" + id;
const endpoint = "https://chatgpt.com/backend-api/conversations/" + id;
const data = { conversation_id: id, current_node: answer, async_status: null, messages: [
  { id: user, author: { role: "user" } },
  { id: answer, author: { role: "assistant" }, status: "finished_successfully", end_turn: true, metadata: { is_complete: true } },
] };
const flush = () => new Promise(resolve => setImmediate(resolve));

function page({ attached = false, body = JSON.stringify(data), enableFails = false, deferBody = false } = {}) {
  const calls = [];
  let finishBody;
  const cdp = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach(version) { assert.equal(attached, false); attached = true; calls.push(["attach", version]); },
    detach() { attached = false; calls.push(["detach"]); cdp.emit("detach"); },
    async sendCommand(method, params) {
      calls.push([method, params]);
      if (method === "Network.enable" && enableFails) throw new Error("FIXTURE_ENABLE_FAILURE");
      if (method === "Network.getResponseBody") return deferBody
        ? new Promise(resolve => { finishBody = resolve; })
        : { body, base64Encoded: false };
      return {};
    },
  });
  const view = Object.assign(new EventEmitter(), { cdp, isDestroyed: () => false, url: () => chatUrl });
  const emit = (method, details) => cdp.emit("message", {}, method, details);
  const load = (response = {}, requestId = "fixture-request") => {
    emit("Network.requestWillBeSent", { requestId, request: { method: "GET", url: endpoint } });
    emit("Network.responseReceived", { requestId, response: { url: endpoint, status: 200, mimeType: "application/json", ...response } });
    emit("Network.loadingFinished", { requestId, encodedDataLength: body.length });
  };
  return { view, calls, emit, load, finish: () => finishBody?.({ body, base64Encoded: false }) };
}

test("cloud snapshots use an attached CDP port and dispose only their own listeners", async () => {
  const f = page({ attached: true });
  const reader = observeCloudConversation(f.view, chatUrl, () => 123);
  f.load();
  await flush();
  assert.deepEqual(reader(), { turnId: user, responseId: answer, phase: "complete", observedAt: 123 });
  assert.equal(f.calls.filter(x => x[0] === "attach").length, 0);
  reader.dispose(); reader.dispose();
  assert.equal(reader(), undefined);
  assert.equal(f.view.cdp.listenerCount("message"), 0);
  assert.equal(f.view.listenerCount("did-start-loading"), 0);
  assert.equal(f.view.cdp.isAttached(), true);
});

test("cloud snapshots discard cached, redirected and late responses", async () => {
  for (const fields of [{ fromDiskCache: true }, { url: endpoint + "/other" }]) {
    const f = page();
    const reader = observeCloudConversation(f.view, chatUrl);
    f.load(fields); await flush();
    assert.equal(reader(), undefined);
    assert.equal(f.calls.filter(x => x[0] === "Network.getResponseBody").length, 0);
    reader.dispose();
  }
  const f = page({ deferBody: true });
  const reader = observeCloudConversation(f.view, chatUrl);
  f.load(); f.view.emit("did-start-loading"); f.finish(); await flush();
  assert.equal(reader(), undefined);
  reader.dispose();
});

test("discovery consumes only matching responses and drops late work after dispose or navigation", async () => {
  for (const end of ["dispose", "navigation", "detach"]) {
    const f = page({ attached: true, deferBody: true });
    const received = [];
    const dispose = await observeDiscoveryRateLimits(f.view, () => {}, undefined, (url, body) => received.push({ url, body }));
    f.load();
    if (end === "dispose") dispose();
    else if (end === "navigation") f.view.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    else f.view.cdp.emit("detach");
    f.finish(); await flush();
    assert.deepEqual(received, []);
    dispose();
    assert.equal(f.view.listenerCount("did-start-navigation"), 0);
    assert.equal(f.calls.filter(x => x[0] === "attach").length, 0);
  }
  const f = page();
  const received = [];
  const dispose = await observeDiscoveryRateLimits(f.view, () => {}, undefined, (url, body) => received.push({ url, body }));
  f.load({ url: "https://example.invalid/" }); await flush();
  assert.deepEqual(received, []);
  f.load(); await flush();
  assert.deepEqual(received, [{ url: chatUrl, body: data }]);
  dispose();
});

test("failed Network.enable cleans subscriptions and never detaches an existing session", async () => {
  for (const attached of [false, true]) {
    const f = page({ attached, enableFails: true });
    await assert.rejects(observeDiscoveryRateLimits(f.view, () => {}), /FIXTURE_ENABLE_FAILURE/);
    assert.equal(f.view.cdp.listenerCount("message"), 0);
    assert.equal(f.view.listenerCount("did-start-navigation"), 0);
    assert.equal(f.calls.filter(x => x[0] === "detach").length, attached ? 0 : 1);
  }
});

test("shared input verifies native chips before its one send and marks pre-send failure", async () => {
  const calls = [];
  const plugin = { name: "Fixture Tool", appId: "asdk_app_fixture" };
  const port = {
    assertActive() {}, focus() {}, wait: async () => {},
    async insertText(text) { calls.push(["text", text]); },
    async read(action) {
      calls.push(["read", action]);
      if (action === "select_plugin") return { selected: true };
      if (action === "plugin_state") return { draftText: "", selectedPlugins: [plugin] };
      if (action === "send") return { clicked: true };
      return {};
    },
  };
  await sendContinuationInput(port, { prompt: "synthetic task", plugins: [plugin] });
  assert.deepEqual(calls.filter(x => x[0] === "text").map(x => x[1]), ["@", plugin.name, "synthetic task"]);
  assert.equal(calls.filter(x => x[1] === "send").length, 1);
  await assert.rejects(sendContinuationInput({ ...port, read: async () => ({ error: "TARGET_CHANGED" }) }, { prompt: "synthetic task", plugins: [] }), error => error.beforeSend === true);
});
